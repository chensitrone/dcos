#include "job_runner.hpp"

#include <windows.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <limits>
#include <string>
#include <vector>

namespace {

using dcos::slice_a::job_runner::NativeDisposition;
using dcos::slice_a::job_runner::NativeDispositionName;
using dcos::slice_a::job_runner::NativeFailureStageName;
using dcos::slice_a::job_runner::RunnerContract;
using dcos::slice_a::job_runner::RunnerResult;

constexpr wchar_t kPowerShellPath[] =
    L"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
constexpr wchar_t kCurrentDirectory[] = L"C:\\Windows\\System32";
constexpr wchar_t kProtocol[] = L"DCOS_SLICE_A_JOB_WRAPPER_V1";
constexpr wchar_t kInputId[] = L"DCOS_SLICE_A_DIAGNOSTIC_INERT_V1";
constexpr wchar_t kTimeout[] = L"30000";
constexpr wchar_t kCleanupTimeout[] = L"5000";
constexpr wchar_t kAttempt[] = L"1";

// Stage I-A deliberately leaves all executable/input identities unresolved.
// A later reviewed packet revision must replace these sentinels and flip the
// guard. Until then every invocation fails before Job or process creation.
constexpr bool kImplementationBindingsResolved = false;
constexpr wchar_t kInputSha256[] = L"__DCOS_UNRESOLVED_INPUT_SHA256__";
constexpr wchar_t kEncodedCommand[] = L"__DCOS_UNRESOLVED_ENCODED_COMMAND__";
constexpr char kInputSha256Utf8[] = "__DCOS_UNRESOLVED_INPUT_SHA256__";

constexpr std::size_t kHeaderCap = 16384;
constexpr std::size_t kStdoutCap = 65536;
constexpr std::size_t kStderrCap = 65536;
constexpr std::size_t kFrameCap = 147476;

bool Equals(const wchar_t* value, const wchar_t* expected) {
  if (value == nullptr || expected == nullptr) return false;
  return std::wstring(value) == expected;
}

bool ValidateExactArguments(int argc, wchar_t** argv) {
  return argc == 15 && Equals(argv[1], L"--protocol") && Equals(argv[2], kProtocol) &&
         Equals(argv[3], L"--input-id") && Equals(argv[4], kInputId) &&
         Equals(argv[5], L"--input-sha256") && Equals(argv[6], kInputSha256) &&
         Equals(argv[7], L"--encoded-command") && Equals(argv[8], kEncodedCommand) &&
         Equals(argv[9], L"--timeout-ms") && Equals(argv[10], kTimeout) &&
         Equals(argv[11], L"--cleanup-timeout-ms") &&
         Equals(argv[12], kCleanupTimeout) && Equals(argv[13], L"--attempt") &&
         Equals(argv[14], kAttempt);
}

void AppendBoolean(std::string* json, bool value) {
  json->append(value ? "true" : "false");
}

void AppendQuoted(std::string* json, const char* value) {
  // Every caller is a compile-time alphanumeric/underscore protocol literal.
  json->push_back('"');
  json->append(value);
  json->push_back('"');
}

void AppendNullableInt32(std::string* json, bool present, std::int32_t value) {
  if (!present) {
    json->append("null");
    return;
  }
  json->append(std::to_string(value));
}

void AppendNullableUint32(std::string* json, bool present, std::uint32_t value) {
  if (!present) {
    json->append("null");
    return;
  }
  json->append(std::to_string(value));
}

std::string BuildCanonicalHeader(const RunnerResult& result) {
  std::string json;
  json.reserve(1024);
  json.append("{\"schemaVersion\":1,\"protocolVersion\":");
  AppendQuoted(&json, "DCOS_SLICE_A_JOB_WRAPPER_V1");
  json.append(",\"helperVersion\":");
  AppendQuoted(&json, "1.0.0");
  json.append(",\"inputId\":");
  AppendQuoted(&json, "DCOS_SLICE_A_DIAGNOSTIC_INERT_V1");
  json.append(",\"inputSha256\":");
  AppendQuoted(&json, kInputSha256Utf8);
  json.append(",\"executionAttempt\":1,\"invocationCount\":1,\"retryCount\":0,");
  json.append("\"fallbackUsed\":false,\"processCreated\":");
  AppendBoolean(&json, result.process_created);
  json.append(",\"jobAssigned\":");
  AppendBoolean(&json, result.job_assigned);
  json.append(",\"membershipVerifiedBeforeResume\":");
  AppendBoolean(&json, result.membership_verified_before_resume);
  json.append(",\"resumed\":");
  AppendBoolean(&json, result.resumed);
  json.append(",\"primaryExitCode\":");
  AppendNullableInt32(&json, result.has_primary_exit_code, result.primary_exit_code);
  json.append(",\"executionTimedOut\":");
  AppendBoolean(&json, result.execution_timed_out);
  json.append(",\"terminationIssued\":");
  AppendBoolean(&json, result.termination_issued);
  json.append(",\"cleanupComplete\":");
  AppendBoolean(&json, result.cleanup_complete);
  json.append(",\"assignedProcessCount\":");
  AppendNullableUint32(
      &json,
      result.has_assigned_process_count,
      result.assigned_process_count);
  json.append(",\"activeProcessCount\":");
  AppendNullableUint32(
      &json,
      result.has_active_process_count,
      result.active_process_count);
  json.append(",\"stdoutLength\":");
  json.append(std::to_string(result.powershell_stdout.size()));
  json.append(",\"stderrLength\":");
  json.append(std::to_string(result.powershell_stderr.size()));
  json.append(",\"nativeFailureStage\":");
  AppendQuoted(&json, NativeFailureStageName(result.failure_stage));
  json.append(",\"nativeDisposition\":");
  AppendQuoted(&json, NativeDispositionName(result.disposition));
  json.push_back('}');
  return json;
}

void AppendUint32LittleEndian(std::vector<std::uint8_t>* frame, std::uint32_t value) {
  frame->push_back(static_cast<std::uint8_t>(value & 0xff));
  frame->push_back(static_cast<std::uint8_t>((value >> 8) & 0xff));
  frame->push_back(static_cast<std::uint8_t>((value >> 16) & 0xff));
  frame->push_back(static_cast<std::uint8_t>((value >> 24) & 0xff));
}

bool FitsUint32(std::size_t value) {
  return value <= std::numeric_limits<std::uint32_t>::max();
}

bool BuildFrame(const RunnerResult& result, std::vector<std::uint8_t>* frame) {
  const std::string header = BuildCanonicalHeader(result);
  if (header.size() > kHeaderCap || result.powershell_stdout.size() > kStdoutCap ||
      result.powershell_stderr.size() > kStderrCap || !FitsUint32(header.size()) ||
      !FitsUint32(result.powershell_stdout.size()) ||
      !FitsUint32(result.powershell_stderr.size())) {
    return false;
  }

  const std::size_t total = 8 + 12 + header.size() + result.powershell_stdout.size() +
                            result.powershell_stderr.size();
  if (total > kFrameCap) return false;

  frame->reserve(total);
  const std::array<std::uint8_t, 8> magic{'D', 'C', 'O', 'S', 'J', '1', 0, 0};
  frame->insert(frame->end(), magic.begin(), magic.end());
  AppendUint32LittleEndian(frame, static_cast<std::uint32_t>(header.size()));
  AppendUint32LittleEndian(
      frame,
      static_cast<std::uint32_t>(result.powershell_stdout.size()));
  AppendUint32LittleEndian(
      frame,
      static_cast<std::uint32_t>(result.powershell_stderr.size()));
  frame->insert(frame->end(), header.begin(), header.end());
  frame->insert(
      frame->end(),
      result.powershell_stdout.begin(),
      result.powershell_stdout.end());
  frame->insert(
      frame->end(),
      result.powershell_stderr.begin(),
      result.powershell_stderr.end());
  return frame->size() == total;
}

bool WriteExactFrame(HANDLE output, const std::vector<std::uint8_t>& frame) {
  std::size_t offset = 0;
  while (offset < frame.size()) {
    const std::size_t remaining = frame.size() - offset;
    const DWORD chunk = static_cast<DWORD>(std::min<std::size_t>(
        remaining,
        std::numeric_limits<DWORD>::max()));
    DWORD written = 0;
    if (!WriteFile(output, frame.data() + offset, chunk, &written, nullptr) ||
        written == 0) {
      return false;
    }
    offset += written;
  }
  return true;
}

RunnerContract ProductionContract() {
  RunnerContract contract{};
  contract.application_path = kPowerShellPath;
  contract.command_line = std::wstring(L"\"") + kPowerShellPath +
                          L"\" -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
                          kEncodedCommand;
  contract.current_directory = kCurrentDirectory;
  contract.protocol_version = "DCOS_SLICE_A_JOB_WRAPPER_V1";
  contract.helper_version = "1.0.0";
  contract.input_id = "DCOS_SLICE_A_DIAGNOSTIC_INERT_V1";
  contract.input_sha256 = kInputSha256Utf8;
  return contract;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (!kImplementationBindingsResolved || !ValidateExactArguments(argc, argv)) {
    // Fail closed with no Job/process creation and no raw diagnostic output.
    return 78;
  }

  const RunnerResult result =
      dcos::slice_a::job_runner::RunJobBoundPowerShell(ProductionContract());
  std::vector<std::uint8_t> frame;
  if (!BuildFrame(result, &frame)) return 79;

  const HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
  if (output == nullptr || output == INVALID_HANDLE_VALUE ||
      !WriteExactFrame(output, frame)) {
    return 80;
  }

  if (result.disposition == NativeDisposition::kSuccessCandidate) return 0;
  if (result.disposition == NativeDisposition::kError) return 1;
  return 2;
}
