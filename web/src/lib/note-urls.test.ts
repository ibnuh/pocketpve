import { describe, expect, it } from "vitest";
import { noteLink, noteResource } from "./note-urls.ts";

const origin = "https://pp.example";

describe("noteResource", () => {
  it("keeps only images carried inside the note", () => {
    expect(noteResource("data:image/png;base64,AAAA")).toBe(true);
    for (const url of ["/api/pve/nodes/n/query-url-metadata?url=x", "../api/backups", "https://pp.example/api/backups", "https://tracker.example/x.png", "//pp.example/api", "data:text/html,x", ""])
      expect(noteResource(url), url).toBe(false);
  });
});

describe("noteLink", () => {
  it("keeps sections, mail and pages elsewhere", () => {
    for (const href of ["#top", "mailto:a@example.com", "https://example.com/x", "http://pp.example:8080/x", "https://sub.pp.example/x"]) expect(noteLink(href, origin), href).toBe(true);
  });
  it("drops links back into the app and other schemes", () => {
    for (const href of ["https://pp.example/api/backups", "http://pp.example/api/backups", "HTTPS://PP.EXAMPLE:443/%61pi/x", "https:api/backups", "https:/api/backups", "/api/backups", "javascript:alert(1)", "//evil.example", "https://[bad"])
      expect(noteLink(href, origin), href).toBe(false);
  });
});
