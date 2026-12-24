/** A note as it is written, for when it is not rendered. Apart from note-html.ts so that the page
 *  can have this without marked. */
export const plainHtml = (text: string): string => `<pre>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
