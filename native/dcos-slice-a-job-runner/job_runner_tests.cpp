#include "job_runner.hpp"

#include <cstdint>
#include <string>

namespace {

using dcos::slice_a::job_runner::NativeDisposition;
using dcos::slice_a::job_runner::NativeFailureStage;
using dcos::slice_a::job_runner::RunnerContract;
using dcos::slice_a::job_runner::RunnerResult;

constexpr wchar_t kPowerShellPath[] =
    L"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
constexpr wchar_t kCurrentDirectory[] = L"C:\\Windows\\System32";

// These test-only inert inputs remain deliberately unresolved in Stage I-A.
// Stage I-B may bind reviewed fixed fixtures in this test executable only.
constexpr bool kTestBindingsResolved = false;
constexpr wchar_t kNormalEncodedCommand[] = L"__DCOS_UNRESOLVED_TEST_NORMAL__";
constexpr wchar_t kTimeoutEncodedCommand[] = L"__DCOS_UNRESOLVED_TEST_TIMEOUT__";
constexpr wchar_t kOverflowEncodedCommand[] = L"__DCOS_UNRESOLVED_TEST_OVERFLOW__";
constexpr wchar_t kDescendantEncodedCommand[] = L"__DCOS_UNRESOLVED_TEST_DESCENDANT__";
constexpr char kTestInputSha256[] = "__DCOS_UNRESOLVED_TEST_INPUT_SHA256__";

RunnerContract FixedContract(const wchar_t* encoded_command) {
  RunnerContract contract{};
  contract.application_path = kPowerShellPath;
  contract.command_line = std::wstring(L"\"") + kPowerShellPath +
                          L"\" -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
                          encoded_command;
  contract.current_directory = kCurrentDirectory;
  contract.protocol_version = "DCOS_SLICE_A_JOB_WRAPPER_V1";
  contract.helper_version = "1.0.0";
  contract.input_id = "DCOS_SLICE_A_DIAGNOSTIC_INERT_V1";
  contract.input_sha256 = kTestInputSha256;
  return contract;
}

bool ExpectNormalExit() {
  const RunnerResult result = dcos::slice_a::job_runner::RunJobBoundPowerShell(
      FixedContract(kNormalEncodedCommand));
  return result.failure_stage == NativeFailureStage::kNone &&
         result.disposition == NativeDisposition::kSuccessCandidate &&
         result.process_created && result.job_assigned &&
         result.membership_verified_before_resume && result.resumed &&
         result.has_primary_exit_code && result.primary_exit_code == 0 &&
         result.cleanup_complete && result.has_assigned_process_count &&
         result.assigned_process_count == 0 && result.has_active_process_count &&
         result.active_process_count == 0;
}

bool ExpectTimeoutCleanup() {
  const RunnerResult result = dcos::slice_a::job_runner::RunJobBoundPowerShell(
      FixedContract(kTimeoutEncodedCommand));
  return result.failure_stage == NativeFailureStage::kTimeout &&
         result.disposition == NativeDisposition::kError &&
         result.execution_timed_out && result.termination_issued &&
         result.cleanup_complete && result.assigned_process_count == 0 &&
         result.active_process_count == 0;
}

bool ExpectOverflowFailure() {
  const RunnerResult result = dcos::slice_a::job_runner::RunJobBoundPowerShell(
      FixedContract(kOverflowEncodedCommand));
  return result.failure_stage == NativeFailureStage::kStdoutCaptureFailed &&
         result.disposition == NativeDisposition::kError && result.cleanup_complete &&
         (result.powershell_stdout.size() == 65536 ||
          result.powershell_stderr.size() == 65536);
}

bool ExpectDescendantFailClosed() {
  const RunnerResult result = dcos::slice_a::job_runner::RunJobBoundPowerShell(
      FixedContract(kDescendantEncodedCommand));
  return result.failure_stage == NativeFailureStage::kUnknown &&
         result.disposition == NativeDisposition::kUnknownBlocked &&
         result.termination_issued && result.cleanup_complete &&
         result.assigned_process_count == 0 && result.active_process_count == 0;
}

}  // namespace

int main() {
  if (!kTestBindingsResolved) {
    // A source-only candidate must never silently skip and report PASS.
    return 78;
  }
  if (!ExpectNormalExit()) return 1;
  if (!ExpectTimeoutCleanup()) return 2;
  if (!ExpectOverflowFailure()) return 3;
  if (!ExpectDescendantFailClosed()) return 4;
  return 0;
}
