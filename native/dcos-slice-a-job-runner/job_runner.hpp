#pragma once

#ifndef _WIN32
#error "DCOS Slice A Job runner is Windows-only"
#endif

#include <windows.h>

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace dcos::slice_a::job_runner {

enum class NativeFailureStage {
  kNone,
  kContractLoadFailed,
  kPayloadLoadFailed,
  kProcessCreateFailed,
  kPowerShellStartFailed,
  kPowerShellExitFailed,
  kStdoutCaptureFailed,
  kTimeout,
  kUnknown,
};

enum class NativeDisposition {
  kSuccessCandidate,
  kError,
  kUnknownBlocked,
};

struct RunnerContract final {
  std::wstring application_path;
  std::wstring command_line;
  std::wstring current_directory;
  std::string protocol_version;
  std::string helper_version;
  std::string input_id;
  std::string input_sha256;
  DWORD execution_timeout_ms = 30000;
  DWORD cleanup_timeout_ms = 5000;
  DWORD drain_grace_ms = 250;
  std::size_t stdout_cap = 65536;
  std::size_t stderr_cap = 65536;
};

struct RunnerResult final {
  NativeFailureStage failure_stage = NativeFailureStage::kUnknown;
  NativeDisposition disposition = NativeDisposition::kUnknownBlocked;

  bool process_created = false;
  bool job_assigned = false;
  bool membership_verified_before_resume = false;
  bool resumed = false;
  bool has_primary_exit_code = false;
  std::int32_t primary_exit_code = 0;
  bool execution_timed_out = false;
  bool termination_issued = false;
  bool cleanup_complete = false;
  bool has_assigned_process_count = false;
  std::uint32_t assigned_process_count = 0;
  bool has_active_process_count = false;
  std::uint32_t active_process_count = 0;

  std::vector<std::uint8_t> powershell_stdout;
  std::vector<std::uint8_t> powershell_stderr;
};

// Internal lifecycle entrypoint. The production and test executables are the
// only permitted compile-time importers. This function does not select a
// process, environment, command, timeout, or current directory from runtime
// caller input; each importer supplies a reviewed compile-time contract.
RunnerResult RunJobBoundPowerShell(const RunnerContract& contract);

const char* NativeFailureStageName(NativeFailureStage stage) noexcept;
const char* NativeDispositionName(NativeDisposition disposition) noexcept;

}  // namespace dcos::slice_a::job_runner
