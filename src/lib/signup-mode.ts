// How a friend's sign-up gets from /join to Connect (lane 71796, from lane 71780's design section 7 and
// Rem's rulings of Dec 19, 2:43 AM). Two switches, both read from the environment:
//
//   ALLOWLIST_MODE   `robot` (the default): Rem taps Approve on /admin/requests and the Zenbook's
//                    approver adds the address in Spotify's User Management; when the robot is
//                    blocked, the request waits on the same page for Rem's own add and "Added".
//                    `manual`: Rem adds the address in the dashboard himself and taps "Added".
//   APPROVAL_CHANNEL `push` (the default): Rem's decision comes only from /admin/requests behind his
//                    own session; the approver's secret cannot approve or decline anyone, nor list
//                    the requests still waiting for him (section 7, A2). `email`: lane 71777's
//                    reply-by-mail channel, where the approver posts his decision with the secret.

export type AllowlistMode = "robot" | "manual";
export type ApprovalChannel = "push" | "email";

type Env = Record<string, string | undefined>;

export const allowlistMode = (env: Env = process.env): AllowlistMode => (env.ALLOWLIST_MODE?.trim() === "manual" ? "manual" : "robot");

export const approvalChannel = (env: Env = process.env): ApprovalChannel => (env.APPROVAL_CHANNEL?.trim() === "email" ? "email" : "push");
