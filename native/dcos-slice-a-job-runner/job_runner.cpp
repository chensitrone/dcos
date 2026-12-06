#include "job_runner.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstring>
#include <limits>
#include <utility>

namespace dcos::slice_a::job_runner {
namespace {

constexpr DWORD kReaderChunkBytes = 4096;
constexpr DWORD kResidualPollMs = 50;
constexpr std::size_t kInitialJobPidCapacity = 16;
constexpr std::size_t kMaximumJobPidCapacity = 256;
constexpr unsigned kRequiredStableZeroSamples = 2;

bool IsValidHandle(HANDLE handle) noexcept {
  return handle != nullptr && handle != INVALID_HANDLE_VALUE;
}

bool CloseOwnedHandle(HANDLE* handle) noexcept {
  if (handle != nullptr && IsValidHandle(*handle)) {
    if (!CloseHandle(*handle)) return false;
    *handle = nullptr;
  }
  return true;
}

struct ReaderState final {
  HANDLE read_handle = nullptr;
  std::size_t cap = 0;
  std::vector<std::uint8_t> bytes;
  std::atomic<bool> overflow{false};
  std::atomic<bool> read_failed{false};
};

DWORD WINAPI PipeReaderEntry(void* raw) {
  auto* state = static_cast<ReaderState*>(raw);
  std::array<std::uint8_t, kReaderChunkBytes> chunk{};

  for (;;) {
    DWORD count = 0;
    const BOOL ok = ReadFile(
        state->read_handle,
        chunk.data(),
        static_cast<DWORD>(chunk.size()),
        &count,
        nullptr);
    if (!ok) {
      if (GetLastError() != ERROR_BROKEN_PIPE) {
        state->read_failed.store(true, std::memory_order_release);
      }
      return 0;
    }
    if (count == 0) {
      return 0;
    }

    const std::size_t available = state->cap - std::min(state->cap, state->bytes.size());
    const std::size_t keep = std::min<std::size_t>(available, count);
    if (keep > 0) {
      state->bytes.insert(state->bytes.end(), chunk.begin(), chunk.begin() + keep);
    }
    if (keep != count) {
      // Continue draining into the fixed chunk after the cap. Stopping here
      // could fill the pipe and deadlock process or Job cleanup.
      state->overflow.store(true, std::memory_order_release);
    }
  }
}

struct ReaderThreads final {
  ReaderState stdout_state;
  ReaderState stderr_state;
  HANDLE stdout_thread = nullptr;
  HANDLE stderr_thread = nullptr;
};

bool ReadersAreLive(const ReaderThreads& readers) {
  return IsValidHandle(readers.stdout_thread) &&
         IsValidHandle(readers.stderr_thread) &&
         WaitForSingleObject(readers.stdout_thread, 0) == WAIT_TIMEOUT &&
         WaitForSingleObject(readers.stderr_thread, 0) == WAIT_TIMEOUT;
}

bool JoinCreatedReaders(
    ReaderThreads* readers,
    DWORD timeout_ms,
    bool* joined_within_deadline) {
  std::array<HANDLE, 2> handles{};
  DWORD count = 0;
  if (IsValidHandle(readers->stdout_thread)) handles[count++] = readers->stdout_thread;
  if (IsValidHandle(readers->stderr_thread)) handles[count++] = readers->stderr_thread;
  if (count == 0) {
    *joined_within_deadline = true;
    return true;
  }

  DWORD wait = WaitForMultipleObjects(count, handles.data(), TRUE, timeout_ms);
  if (wait >= WAIT_OBJECT_0 && wait < WAIT_OBJECT_0 + count) {
    *joined_within_deadline = true;
    return true;
  }

  *joined_within_deadline = false;
  // Never abandon or terminate a blocked reader. If EOF cannot be observed,
  // remain fail-stopped until the Node helper-envelope timeout terminates this
  // helper, which can only yield UNKNOWN / BLOCKED.
  for (;;) {
    wait = WaitForMultipleObjects(count, handles.data(), TRUE, INFINITE);
    if (wait >= WAIT_OBJECT_0 && wait < WAIT_OBJECT_0 + count) return true;
  }
}

bool CloseReaderHandles(ReaderThreads* readers) noexcept {
  bool closed = true;
  closed = CloseOwnedHandle(&readers->stdout_thread) && closed;
  closed = CloseOwnedHandle(&readers->stderr_thread) && closed;
  closed = CloseOwnedHandle(&readers->stdout_state.read_handle) && closed;
  closed = CloseOwnedHandle(&readers->stderr_state.read_handle) && closed;
  return closed;
}

bool CreateInheritablePipe(HANDLE* read_handle, HANDLE* write_handle) {
  SECURITY_ATTRIBUTES attributes{};
  attributes.nLength = sizeof(attributes);
  attributes.bInheritHandle = TRUE;
  if (!CreatePipe(read_handle, write_handle, &attributes, 0)) return false;
  if (!SetHandleInformation(*read_handle, HANDLE_FLAG_INHERIT, 0)) {
    CloseOwnedHandle(read_handle);
    CloseOwnedHandle(write_handle);
    return false;
  }
  return true;
}

struct JobSnapshot final {
  std::uint32_t assigned = 0;
  std::uint32_t listed = 0;
  std::uint32_t active = 0;
  std::vector<ULONG_PTR> process_ids;
};

bool QueryJobSnapshot(HANDLE job, JobSnapshot* snapshot) {
  std::size_t capacity = kInitialJobPidCapacity;
  for (;;) {
    const std::size_t bytes = sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) +
                              ((capacity - 1) * sizeof(ULONG_PTR));
    if (bytes > std::numeric_limits<DWORD>::max()) return false;
    const std::size_t aligned_units =
        (bytes + sizeof(std::max_align_t) - 1) / sizeof(std::max_align_t);
    std::vector<std::max_align_t> storage(aligned_units);
    auto* list = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(storage.data());
    if (QueryInformationJobObject(
            job,
            JobObjectBasicProcessIdList,
            list,
            static_cast<DWORD>(bytes),
            nullptr)) {
      if (list->NumberOfProcessIdsInList > list->NumberOfAssignedProcesses ||
          list->NumberOfProcessIdsInList > capacity) {
        return false;
      }
      if (list->NumberOfProcessIdsInList != list->NumberOfAssignedProcesses) {
        if (capacity >= kMaximumJobPidCapacity) return false;
        capacity = std::min(
            std::max<std::size_t>(capacity * 2, list->NumberOfAssignedProcesses),
            kMaximumJobPidCapacity);
        continue;
      }

      JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
      if (!QueryInformationJobObject(
              job,
              JobObjectBasicAccountingInformation,
              &accounting,
              sizeof(accounting),
              nullptr)) {
        return false;
      }

      snapshot->assigned = list->NumberOfAssignedProcesses;
      snapshot->listed = list->NumberOfProcessIdsInList;
      snapshot->active = accounting.ActiveProcesses;
      snapshot->process_ids.assign(
          list->ProcessIdList,
          list->ProcessIdList + list->NumberOfProcessIdsInList);
      return true;
    }

    if (GetLastError() != ERROR_MORE_DATA || capacity >= kMaximumJobPidCapacity) {
      return false;
    }
    capacity = std::min(capacity * 2, kMaximumJobPidCapacity);
  }
}

void CopySnapshotCounts(const JobSnapshot& snapshot, RunnerResult* result) {
  result->has_assigned_process_count = true;
  result->assigned_process_count = snapshot.assigned;
  result->has_active_process_count = true;
  result->active_process_count = snapshot.active;
}

bool VerifyPrimaryMembership(HANDLE job, DWORD process_id, RunnerResult* result) {
  JobSnapshot snapshot{};
  if (!QueryJobSnapshot(job, &snapshot)) return false;
  CopySnapshotCounts(snapshot, result);
  return snapshot.assigned == 1 && snapshot.listed == 1 && snapshot.active == 1 &&
         snapshot.process_ids.size() == 1 && snapshot.process_ids[0] == process_id;
}

bool ProveResidualZero(HANDLE job, DWORD cleanup_timeout_ms, RunnerResult* result) {
  const DWORD iterations = std::max<DWORD>(
      kRequiredStableZeroSamples,
      (cleanup_timeout_ms + kResidualPollMs - 1) / kResidualPollMs);
  unsigned stable_zero = 0;
  for (DWORD index = 0; index < iterations; ++index) {
    JobSnapshot snapshot{};
    if (QueryJobSnapshot(job, &snapshot)) {
      CopySnapshotCounts(snapshot, result);
      if (snapshot.assigned == 0 && snapshot.listed == 0 && snapshot.active == 0 &&
          snapshot.process_ids.empty()) {
        stable_zero += 1;
        if (stable_zero >= kRequiredStableZeroSamples) return true;
      } else {
        stable_zero = 0;
      }
    } else {
      stable_zero = 0;
    }
    WaitForSingleObject(job, kResidualPollMs);
  }
  return false;
}

bool ProcessIsInactive(HANDLE process) {
  DWORD exit_code = STILL_ACTIVE;
  return GetExitCodeProcess(process, &exit_code) && exit_code != STILL_ACTIVE;
}

bool IsUpperSha256(const std::string& value) {
  if (value.size() != 64) return false;
  return std::all_of(value.begin(), value.end(), [](char character) {
    return (character >= '0' && character <= '9') ||
           (character >= 'A' && character <= 'F');
  });
}

bool TerminateExactSuspendedProcess(HANDLE process, DWORD cleanup_timeout_ms) {
  if (ProcessIsInactive(process)) return true;
  if (!TerminateProcess(process, 1)) return false;
  if (WaitForSingleObject(process, cleanup_timeout_ms) != WAIT_OBJECT_0) return false;
  return ProcessIsInactive(process);
}

bool CloseChildSideHandles(
    HANDLE* stdout_write,
    HANDLE* stderr_write,
    HANDLE* stdin_read,
    HANDLE* stdin_write) noexcept {
  bool closed = true;
  closed = CloseOwnedHandle(stdout_write) && closed;
  closed = CloseOwnedHandle(stderr_write) && closed;
  closed = CloseOwnedHandle(stdin_read) && closed;
  closed = CloseOwnedHandle(stdin_write) && closed;
  return closed;
}

bool ValidateContract(const RunnerContract& contract) {
  return !contract.application_path.empty() && !contract.command_line.empty() &&
         !contract.current_directory.empty() && !contract.protocol_version.empty() &&
         !contract.helper_version.empty() && !contract.input_id.empty() &&
          IsUpperSha256(contract.input_sha256) && contract.execution_timeout_ms == 30000 &&
         contract.cleanup_timeout_ms == 5000 && contract.drain_grace_ms == 250 &&
         contract.stdout_cap == 65536 && contract.stderr_cap == 65536;
}

}  // namespace

RunnerResult RunJobBoundPowerShell(const RunnerContract& contract) {
  RunnerResult result{};
  result.failure_stage = NativeFailureStage::kContractLoadFailed;
  result.disposition = NativeDisposition::kError;
  if (!ValidateContract(contract)) return result;

  HANDLE job = nullptr;
  HANDLE stdout_write = nullptr;
  HANDLE stderr_write = nullptr;
  HANDLE stdin_read = nullptr;
  HANDLE stdin_write = nullptr;
  PROCESS_INFORMATION process_info{};
  ReaderThreads readers{};
  readers.stdout_state.cap = contract.stdout_cap;
  readers.stderr_state.cap = contract.stderr_cap;

  auto finish = [&](NativeFailureStage stage, NativeDisposition disposition) {
    result.failure_stage = stage;
    result.disposition = disposition;
    result.powershell_stdout = std::move(readers.stdout_state.bytes);
    result.powershell_stderr = std::move(readers.stderr_state.bytes);
    return result;
  };

  job = CreateJobObjectW(nullptr, nullptr);
  if (!IsValidHandle(job)) return finish(NativeFailureStage::kUnknown, NativeDisposition::kUnknownBlocked);

  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
    CloseOwnedHandle(&job);
    return finish(NativeFailureStage::kUnknown, NativeDisposition::kUnknownBlocked);
  }

  bool pipe_setup_ok = CreateInheritablePipe(
      &readers.stdout_state.read_handle,
      &stdout_write);
  pipe_setup_ok = pipe_setup_ok && CreateInheritablePipe(
      &readers.stderr_state.read_handle,
      &stderr_write);
  pipe_setup_ok = pipe_setup_ok && CreateInheritablePipe(&stdin_read, &stdin_write);
  if (pipe_setup_ok) {
    pipe_setup_ok = SetHandleInformation(stdin_write, HANDLE_FLAG_INHERIT, 0) != FALSE;
  }
  if (!pipe_setup_ok) {
    const bool child_handles_closed =
        CloseChildSideHandles(&stdout_write, &stderr_write, &stdin_read, &stdin_write);
    const bool reader_handles_closed = CloseReaderHandles(&readers);
    const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
    const bool job_closed = CloseOwnedHandle(&job);
    result.cleanup_complete =
        child_handles_closed && reader_handles_closed && residual_zero && job_closed;
    return finish(
        result.cleanup_complete ? NativeFailureStage::kStdoutCaptureFailed
                                : NativeFailureStage::kUnknown,
        result.cleanup_complete ? NativeDisposition::kError
                                : NativeDisposition::kUnknownBlocked);
  }

  readers.stdout_thread = CreateThread(
      nullptr,
      0,
      &PipeReaderEntry,
      &readers.stdout_state,
      0,
      nullptr);
  if (IsValidHandle(readers.stdout_thread)) {
    readers.stderr_thread = CreateThread(
        nullptr,
        0,
        &PipeReaderEntry,
        &readers.stderr_state,
        0,
        nullptr);
  }
  if (!IsValidHandle(readers.stdout_thread) || !IsValidHandle(readers.stderr_thread)) {
    const bool child_handles_closed =
        CloseChildSideHandles(&stdout_write, &stderr_write, &stdin_read, &stdin_write);
    bool joined_in_time = false;
    JoinCreatedReaders(&readers, contract.cleanup_timeout_ms, &joined_in_time);
    const bool reader_handles_closed = CloseReaderHandles(&readers);
    const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
    const bool job_closed = CloseOwnedHandle(&job);
    result.cleanup_complete = child_handles_closed && joined_in_time && reader_handles_closed &&
                              residual_zero && job_closed;
    return finish(
        joined_in_time ? NativeFailureStage::kStdoutCaptureFailed
                       : NativeFailureStage::kUnknown,
        joined_in_time ? NativeDisposition::kError
                       : NativeDisposition::kUnknownBlocked);
  }

  SIZE_T attribute_bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &attribute_bytes);
  const bool attribute_size_valid =
      attribute_bytes > 0 &&
      attribute_bytes <= std::numeric_limits<std::size_t>::max() -
                             (sizeof(std::max_align_t) - 1);
  const std::size_t attribute_units = attribute_size_valid
                                          ? (attribute_bytes + sizeof(std::max_align_t) - 1) /
                                                sizeof(std::max_align_t)
                                          : 0;
  std::vector<std::max_align_t> attribute_storage(attribute_units);
  auto* attribute_list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(
      attribute_storage.data());
  const bool attribute_list_initialized = attribute_size_valid &&
                                          InitializeProcThreadAttributeList(
                                              attribute_list,
                                              1,
                                              0,
                                              &attribute_bytes) != FALSE;
  bool attributes_ready = attribute_list_initialized;
  std::array<HANDLE, 3> inherited_handles{stdout_write, stderr_write, stdin_read};
  if (attributes_ready) {
    attributes_ready = UpdateProcThreadAttribute(
                           attribute_list,
                           0,
                           PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                           inherited_handles.data(),
                           inherited_handles.size() * sizeof(HANDLE),
                           nullptr,
                           nullptr) != FALSE;
  }
  if (attributes_ready) attributes_ready = ReadersAreLive(readers);
  if (!attributes_ready) {
    if (attribute_list_initialized) {
      DeleteProcThreadAttributeList(attribute_list);
    }
    const bool child_handles_closed =
        CloseChildSideHandles(&stdout_write, &stderr_write, &stdin_read, &stdin_write);
    bool joined_in_time = false;
    JoinCreatedReaders(&readers, contract.cleanup_timeout_ms, &joined_in_time);
    const bool reader_handles_closed = CloseReaderHandles(&readers);
    const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
    const bool job_closed = CloseOwnedHandle(&job);
    result.cleanup_complete = child_handles_closed && joined_in_time && reader_handles_closed &&
                              residual_zero && job_closed;
    return finish(
        joined_in_time ? NativeFailureStage::kStdoutCaptureFailed
                       : NativeFailureStage::kUnknown,
        joined_in_time ? NativeDisposition::kError
                       : NativeDisposition::kUnknownBlocked);
  }

  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdOutput = stdout_write;
  startup.StartupInfo.hStdError = stderr_write;
  startup.StartupInfo.hStdInput = stdin_read;
  startup.lpAttributeList = attribute_list;

  std::vector<wchar_t> mutable_command(
      contract.command_line.begin(),
      contract.command_line.end());
  mutable_command.push_back(L'\0');
  wchar_t empty_environment[2] = {L'\0', L'\0'};
  constexpr DWORD creation_flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT |
                                   CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;

  const auto execution_start = std::chrono::steady_clock::now();
  const BOOL created = CreateProcessW(
      contract.application_path.c_str(),
      mutable_command.data(),
      nullptr,
      nullptr,
      TRUE,
      creation_flags,
      empty_environment,
      contract.current_directory.c_str(),
      &startup.StartupInfo,
      &process_info);
  DeleteProcThreadAttributeList(attribute_list);

  if (!created || !IsValidHandle(process_info.hProcess) ||
      !IsValidHandle(process_info.hThread)) {
    const bool retained_process_handle = IsValidHandle(process_info.hProcess);
    bool child_inactive = true;
    if (retained_process_handle) {
      result.process_created = true;
      result.termination_issued = true;
      child_inactive = TerminateExactSuspendedProcess(
          process_info.hProcess,
          contract.cleanup_timeout_ms);
    }
    const bool child_handles_closed =
        CloseChildSideHandles(&stdout_write, &stderr_write, &stdin_read, &stdin_write);
    const bool thread_closed = CloseOwnedHandle(&process_info.hThread);
    const bool process_closed = CloseOwnedHandle(&process_info.hProcess);
    bool joined_in_time = false;
    JoinCreatedReaders(&readers, contract.cleanup_timeout_ms, &joined_in_time);
    const bool reader_handles_closed = CloseReaderHandles(&readers);
    const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
    const bool job_closed = CloseOwnedHandle(&job);
    result.cleanup_complete = child_inactive && child_handles_closed && thread_closed &&
                              process_closed &&
                              joined_in_time && reader_handles_closed && residual_zero &&
                              job_closed;
    return finish(
        result.cleanup_complete && !retained_process_handle
            ? NativeFailureStage::kProcessCreateFailed
            : NativeFailureStage::kUnknown,
        result.cleanup_complete && !retained_process_handle
            ? NativeDisposition::kError
            : NativeDisposition::kUnknownBlocked);
  }

  result.process_created = true;
  // The helper must not retain child-side write handles. Closing stdin_write
  // before resume gives the child deterministic EOF.
  const bool child_side_handles_closed =
      CloseChildSideHandles(&stdout_write, &stderr_write, &stdin_read, &stdin_write);
  if (!child_side_handles_closed) {
    result.termination_issued = true;
    const bool child_inactive = TerminateExactSuspendedProcess(
        process_info.hProcess,
        contract.cleanup_timeout_ms);
    const bool child_handles_reclosed =
        CloseChildSideHandles(&stdout_write, &stderr_write, &stdin_read, &stdin_write);
    const bool thread_closed = CloseOwnedHandle(&process_info.hThread);
    const bool process_closed = CloseOwnedHandle(&process_info.hProcess);
    bool joined_in_time = false;
    JoinCreatedReaders(&readers, contract.cleanup_timeout_ms, &joined_in_time);
    const bool reader_handles_closed = CloseReaderHandles(&readers);
    const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
    const bool job_closed = CloseOwnedHandle(&job);
    result.cleanup_complete = child_inactive && child_handles_reclosed && thread_closed &&
                              process_closed && joined_in_time && reader_handles_closed &&
                              residual_zero && job_closed;
    return finish(NativeFailureStage::kUnknown, NativeDisposition::kUnknownBlocked);
  }

  if (!AssignProcessToJobObject(job, process_info.hProcess)) {
    result.termination_issued = true;
    const bool child_inactive = TerminateExactSuspendedProcess(
        process_info.hProcess,
        contract.cleanup_timeout_ms);
    const bool thread_closed = CloseOwnedHandle(&process_info.hThread);
    const bool process_closed = CloseOwnedHandle(&process_info.hProcess);
    bool joined_in_time = false;
    JoinCreatedReaders(&readers, contract.cleanup_timeout_ms, &joined_in_time);
    const bool reader_handles_closed = CloseReaderHandles(&readers);
    const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
    const bool job_closed = CloseOwnedHandle(&job);
    result.cleanup_complete = child_inactive && thread_closed && process_closed &&
                              joined_in_time && reader_handles_closed && residual_zero &&
                              job_closed;
    return finish(NativeFailureStage::kUnknown, NativeDisposition::kUnknownBlocked);
  }
  result.job_assigned = true;

  const DWORD process_id = GetProcessId(process_info.hProcess);
  if (process_id == 0 || !VerifyPrimaryMembership(job, process_id, &result)) {
    result.termination_issued = true;
    const bool job_terminated = TerminateJobObject(job, 1) != FALSE;
    const bool child_inactive = TerminateExactSuspendedProcess(
        process_info.hProcess,
        contract.cleanup_timeout_ms);
    const bool thread_closed = CloseOwnedHandle(&process_info.hThread);
    const bool process_closed = CloseOwnedHandle(&process_info.hProcess);
    const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
    bool joined_in_time = false;
    JoinCreatedReaders(&readers, contract.cleanup_timeout_ms, &joined_in_time);
    const bool reader_handles_closed = CloseReaderHandles(&readers);
    const bool job_closed = CloseOwnedHandle(&job);
    result.cleanup_complete =
        job_terminated && child_inactive && thread_closed && process_closed && residual_zero &&
        joined_in_time && reader_handles_closed && job_closed;
    return finish(NativeFailureStage::kUnknown, NativeDisposition::kUnknownBlocked);
  }
  result.membership_verified_before_resume = true;

  const DWORD previous_suspend_count = ResumeThread(process_info.hThread);
  if (previous_suspend_count != 1) {
    result.termination_issued = true;
    const bool job_terminated = TerminateJobObject(job, 1) != FALSE;
    const bool thread_closed = CloseOwnedHandle(&process_info.hThread);
    const bool process_inactive =
        WaitForSingleObject(process_info.hProcess, contract.cleanup_timeout_ms) ==
            WAIT_OBJECT_0 &&
        ProcessIsInactive(process_info.hProcess);
    const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
    bool joined_in_time = false;
    JoinCreatedReaders(&readers, contract.cleanup_timeout_ms, &joined_in_time);
    const bool process_closed = CloseOwnedHandle(&process_info.hProcess);
    const bool reader_handles_closed = CloseReaderHandles(&readers);
    const bool job_closed = CloseOwnedHandle(&job);
    result.cleanup_complete =
        job_terminated && process_inactive && thread_closed && process_closed && residual_zero &&
        joined_in_time && reader_handles_closed && job_closed;
    return finish(
        result.cleanup_complete ? NativeFailureStage::kPowerShellStartFailed
                                : NativeFailureStage::kUnknown,
        result.cleanup_complete ? NativeDisposition::kError
                                : NativeDisposition::kUnknownBlocked);
  }
  result.resumed = true;
  bool lifecycle_uncertain = !CloseOwnedHandle(&process_info.hThread);
  bool required_termination_succeeded = true;

  DWORD primary_wait = WAIT_TIMEOUT;
  bool output_failure_triggered = false;
  for (;;) {
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - execution_start);
    if (elapsed.count() >= contract.execution_timeout_ms) {
      primary_wait = WAIT_TIMEOUT;
      break;
    }
    const DWORD remaining = contract.execution_timeout_ms -
                            static_cast<DWORD>(elapsed.count());
    primary_wait = WaitForSingleObject(process_info.hProcess, std::min<DWORD>(25, remaining));
    if (primary_wait == WAIT_OBJECT_0 || primary_wait == WAIT_FAILED) break;
    if (primary_wait != WAIT_TIMEOUT) break;
    if (readers.stdout_state.overflow.load(std::memory_order_acquire) ||
        readers.stderr_state.overflow.load(std::memory_order_acquire) ||
        readers.stdout_state.read_failed.load(std::memory_order_acquire) ||
        readers.stderr_state.read_failed.load(std::memory_order_acquire)) {
      output_failure_triggered = true;
      result.termination_issued = true;
      if (!TerminateJobObject(job, 1)) {
        lifecycle_uncertain = true;
        required_termination_succeeded = false;
      }
      break;
    }
  }
  bool unexpected_descendant = false;
  if (output_failure_triggered) {
    // Output failure has already initiated authoritative Job cleanup. Final
    // classification still depends on residual zero and joined readers.
  } else if (primary_wait == WAIT_TIMEOUT) {
    result.execution_timed_out = true;
    result.termination_issued = true;
    if (!TerminateJobObject(job, 1)) {
      lifecycle_uncertain = true;
      required_termination_succeeded = false;
    }
  } else if (primary_wait != WAIT_OBJECT_0) {
    lifecycle_uncertain = true;
    result.termination_issued = true;
    if (!TerminateJobObject(job, 1)) required_termination_succeeded = false;
  } else {
    DWORD exit_code = STILL_ACTIVE;
    if (GetExitCodeProcess(process_info.hProcess, &exit_code) &&
        exit_code != STILL_ACTIVE) {
      result.has_primary_exit_code = true;
      result.primary_exit_code = static_cast<std::int32_t>(exit_code);
    } else {
      lifecycle_uncertain = true;
    }

    std::array<HANDLE, 2> reader_handles{
        readers.stdout_thread,
        readers.stderr_thread};
    const DWORD drained = WaitForMultipleObjects(
        static_cast<DWORD>(reader_handles.size()),
        reader_handles.data(),
        TRUE,
        contract.drain_grace_ms);
    if (!(drained >= WAIT_OBJECT_0 &&
          drained < WAIT_OBJECT_0 + reader_handles.size())) {
      JobSnapshot snapshot{};
      if (!QueryJobSnapshot(job, &snapshot)) {
        lifecycle_uncertain = true;
      } else {
        CopySnapshotCounts(snapshot, &result);
        unexpected_descendant = snapshot.active != 0 || snapshot.assigned != 0 ||
                                snapshot.listed != 0;
      }
      if (unexpected_descendant) {
        result.termination_issued = true;
        if (!TerminateJobObject(job, 1)) {
          lifecycle_uncertain = true;
          required_termination_succeeded = false;
        }
      }
      lifecycle_uncertain = true;
    } else {
      JobSnapshot snapshot{};
      if (!QueryJobSnapshot(job, &snapshot)) {
        lifecycle_uncertain = true;
      } else {
        CopySnapshotCounts(snapshot, &result);
        unexpected_descendant = snapshot.active != 0 || snapshot.assigned != 0 ||
                                snapshot.listed != 0;
        if (unexpected_descendant) {
          result.termination_issued = true;
          if (!TerminateJobObject(job, 1)) {
            lifecycle_uncertain = true;
            required_termination_succeeded = false;
          }
        }
      }
    }
  }

  const bool residual_zero = ProveResidualZero(job, contract.cleanup_timeout_ms, &result);
  bool joined_in_time = false;
  JoinCreatedReaders(&readers, contract.cleanup_timeout_ms, &joined_in_time);
  const bool read_failed = readers.stdout_state.read_failed.load(std::memory_order_acquire) ||
                           readers.stderr_state.read_failed.load(std::memory_order_acquire);
  const bool overflow = readers.stdout_state.overflow.load(std::memory_order_acquire) ||
                        readers.stderr_state.overflow.load(std::memory_order_acquire);

  const bool thread_closed = CloseOwnedHandle(&process_info.hThread);
  const bool process_closed = CloseOwnedHandle(&process_info.hProcess);
  const bool reader_handles_closed = CloseReaderHandles(&readers);
  const bool job_closed =
      CloseOwnedHandle(&job);  // Authoritative Job handle closes last.

  result.cleanup_complete = required_termination_succeeded && residual_zero &&
                            joined_in_time && thread_closed && process_closed &&
                            reader_handles_closed && job_closed;
  if (!result.cleanup_complete || lifecycle_uncertain || unexpected_descendant) {
    return finish(NativeFailureStage::kUnknown, NativeDisposition::kUnknownBlocked);
  }
  if (output_failure_triggered || overflow || read_failed) {
    return finish(NativeFailureStage::kStdoutCaptureFailed, NativeDisposition::kError);
  }
  if (result.execution_timed_out) {
    return finish(NativeFailureStage::kTimeout, NativeDisposition::kError);
  }
  if (!result.has_primary_exit_code || result.primary_exit_code != 0) {
    return finish(NativeFailureStage::kPowerShellExitFailed, NativeDisposition::kError);
  }
  return finish(NativeFailureStage::kNone, NativeDisposition::kSuccessCandidate);
}

const char* NativeFailureStageName(NativeFailureStage stage) noexcept {
  switch (stage) {
    case NativeFailureStage::kNone:
      return "NONE";
    case NativeFailureStage::kContractLoadFailed:
      return "CONTRACT_LOAD_FAILED";
    case NativeFailureStage::kPayloadLoadFailed:
      return "PAYLOAD_LOAD_FAILED";
    case NativeFailureStage::kProcessCreateFailed:
      return "PROCESS_CREATE_FAILED";
    case NativeFailureStage::kPowerShellStartFailed:
      return "PS_START_FAILED";
    case NativeFailureStage::kPowerShellExitFailed:
      return "PS_EXIT_FAILED";
    case NativeFailureStage::kStdoutCaptureFailed:
      return "STDOUT_CAPTURE_FAILED";
    case NativeFailureStage::kTimeout:
      return "TIMEOUT";
    case NativeFailureStage::kUnknown:
      return "UNKNOWN";
  }
  return "UNKNOWN";
}

const char* NativeDispositionName(NativeDisposition disposition) noexcept {
  switch (disposition) {
    case NativeDisposition::kSuccessCandidate:
      return "SUCCESS_CANDIDATE";
    case NativeDisposition::kError:
      return "ERROR";
    case NativeDisposition::kUnknownBlocked:
      return "UNKNOWN_BLOCKED";
  }
  return "UNKNOWN_BLOCKED";
}

}  // namespace dcos::slice_a::job_runner
