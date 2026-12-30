/**
 * CLI layer — commander commands for non-interactive operation.
 * Delegates entirely to src/core; no business logic here.
 */

export { makeScanCommand } from "./scan.js";
export { makeAnalyzeCommand } from "./analyze.js";
export { makeEncodeCommand } from "./encode.js";
export { makeResumeCommand } from "./resume.js";
export { makeReportCommand } from "./report.js";
export { makeProfilesCommand } from "./profiles.js";
export { makeKindsCommand } from "./kindsCommand.js";
export { makeStatusCommand } from "./status.js";
export { makeVerifyCommand } from "./verify.js";
export { makeCleanCommand } from "./clean.js";
export { makeDoctorCommand } from "./doctor.js";
export { makeConfigCommand } from "./configCommand.js";
export { makeCompletionCommand } from "./completion.js";
export { ExitError } from "./errors.js";
