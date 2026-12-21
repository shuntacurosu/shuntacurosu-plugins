// Used by verify-findings.mjs and by hooks/register.ts. The hooks run without Node, so no node: imports.
// The findings array in a review's answer, or undefined when there is none.
export function parseFindings(text) {
  const tryParse = s => { try { return JSON.parse(s); } catch { return undefined; } };
  let v = tryParse(text.trim());
  if (v === undefined) {
    const blocks = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g)]
      .map(m => tryParse(m[1])).filter(x => x !== undefined);
    v = blocks.find(b => Array.isArray(b) || Array.isArray(b && b.findings));
  }
  if (v && !Array.isArray(v)) v = v.findings;
  return Array.isArray(v) ? v : undefined;
}
