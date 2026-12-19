// A stand-in for mail.mjs (lane 71777): records what would be sent, answers readDecisions from a
// list the test controls. readDecisions does not consume (a reply stays readable on later passes),
// which is the harder case for the approver; consume: true makes each decision readable once.

export function createFakeMail({ decisions = [], consume = false } = {}) {
  const mail = {
    sent: [],
    notices: [],
    decisions: [...decisions],
    async sendApprovalRequest({ id, name, email }) {
      const messageId = `<fake-${id}-${mail.sent.length + 1}@lazyboy.invalid>`;
      mail.sent.push({ id: String(id), name, email, messageId });
      return { messageId };
    },
    async readDecisions() {
      const out = mail.decisions.map((d) => ({ ...d }));
      if (consume) mail.decisions = [];
      return out;
    },
    async sendNotice({ subject, text }) {
      const messageId = `<fake-notice-${mail.notices.length + 1}@lazyboy.invalid>`;
      mail.notices.push({ subject, text, messageId });
      return { messageId };
    },
  };
  return mail;
}
