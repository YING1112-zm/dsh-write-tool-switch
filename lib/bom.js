/**
 * BOM handling for every write.
 *
 * A model never sends a byte-order mark, so writing "content as given" silently
 * strips one from any file that has it. This module keeps the mark across
 * writes and removes a stray one the model did send, including on raw bytes,
 * so the final file has at most one mark.
 */
const BOM = '\uFEFF';
/** Split one leading run of BOMs off `text`. */
export function split(text) {
    const stripped = text.replace(/^\uFEFF+/, '');
    return { bom: stripped.length !== text.length, text: stripped };
}
/** Put a BOM back in front of `text` when `bom` is true; never doubles one. */
export function join(text, bom) {
    const stripped = split(text).text;
    return bom ? BOM + stripped : stripped;
}
/** Whether raw bytes begin with the UTF-8 BOM (EF BB BF). */
export function has(content) {
    return content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf;
}
function decode(content) {
    // `ignoreBOM: true` keeps the mark in the string, so `split` can report it.
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(content);
}
/** Decode bytes and report whether they carried a BOM. */
export function decodeBytes(content) {
    return split(decode(content));
}
/**
 * Rewrite bytes so their BOM state matches `bom`.
 * @returns the text without the mark, plus the bytes to write, or `undefined`
 * when the content already matched (so the caller writes nothing).
 */
export function syncBytes(content, bom) {
    const decoded = decode(content);
    const current = split(decoded);
    const canonical = bom ? BOM + current.text : current.text;
    return decoded === canonical
        ? { text: current.text }
        : { text: current.text, bytes: new TextEncoder().encode(canonical) };
}
/** The namespace-style handle the callers use. */
export const Bom = { split, join, has, decodeBytes, syncBytes };
