// Forbids physical Tailwind direction utilities in string literals (RTL interface, Arabic slice).
// Use the logical ones: ms/me, ps/pe, start/end, text-start/text-end, rounded-s/e, border-s/e.
// Justified exceptions (page geometry, viewer canvas): `// eslint-disable-next-line dms/logical-css -- reason`.
const PHYSICAL =
  /(^|[\s:'"`!])-?((ml|mr|pl|pr|left|right|scroll-ml|scroll-mr)-[\w[(]|text-(left|right)(?![\w-])|rounded-(l|r|tl|tr|bl|br)(?![\w])|border-(l|r)(?![\w])|float-(left|right)(?![\w-]))/;

export const logicalCss = {
  meta: { type: 'problem', schema: [], messages: { physical: 'Physical direction class "{{cls}}": use the logical utility (ms/me, ps/pe, start/end, text-start/end, rounded-s/e, border-s/e) so the interface mirrors in RTL, or justify with // eslint-disable-next-line dms/logical-css -- reason.' } },
  create(context) {
    const check = (node, text) => {
      // Only class-like strings: several tokens or a single token that is itself a utility.
      const m = PHYSICAL.exec(text);
      if (m) context.report({ node, messageId: 'physical', data: { cls: m[2] } });
    };
    return {
      Literal(node) {
        if (typeof node.value === 'string' && node.value.length < 400) check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.raw);
      },
    };
  },
};

export default { rules: { 'logical-css': logicalCss } };
