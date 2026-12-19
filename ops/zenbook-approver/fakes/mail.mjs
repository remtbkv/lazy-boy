// A stand-in for mail.mjs (lane 71777): records what would be sent, answers readDecisions from a
// list the test controls. readDecisions does not consume (a reply stays readable on later passes),
// which is the harder case for the approver; consume: true makes each decision readable once.
// Given `known` (ids), it returns only replies naming one of them, as the real one does.

export function createFakeMail({ decisions = [], consume = false } = {}) {
  const mail = {
    sent: [],
    notices: [],
    reads: [],
    decisions: [...decisions],
    async sendApprovalRequest({ id, name, email }) {
      const messageId = `<fake-${id}-${mail.sent.length + 1}@lazyboy.invalid>`;
      mail.sent.push({ id: String(id), name, email, messageId });
      return { messageId };
    },
    async readDecisions({ known } = {}) {
      const ids = known ? new Set([...known].map(String)) : null;
      mail.reads.push(ids ? [...ids] : null);
      const hit = (d) => !ids || ids.has(String(d.id));
      const out = mail.decisions.filter(hit).map((d) => ({ ...d }));
      if (consume) mail.decisions = mail.decisions.filter((d) => !hit(d));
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
