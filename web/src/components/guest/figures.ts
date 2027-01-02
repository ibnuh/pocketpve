import type { ClassAttributes, HTMLAttributes } from "react";
import { meterLook } from "../ui/Meter.tsx";
import { formatBytes, formatBytesPair, formatPercent, ratio } from "../../lib/format.ts";
import { CPU_LEVELS, MEM_LEVELS } from "../../lib/guest-row.ts";
import { guestName } from "../../lib/guests.ts";
import type { GuestResource } from "../../lib/pve-types.ts";

/** What `html` says, parsed the first time it is needed and copied from then on: a tenth of what
 *  `innerHTML` costs in every row. */
function template(html: string): () => DocumentFragment {
  let parsed: HTMLTemplateElement | undefined;
  return () => {
    if (!parsed) {
      parsed = document.createElement("template");
      parsed.innerHTML = html;
    }
    return document.importNode(parsed.content, true);
  };
}

/** One usage of a guest: what the bar shows, and the words beside it. */
export interface Figure {
  /** Where the markup has none. */
  label?: (g: GuestResource) => string;
  value: (g: GuestResource) => number | undefined;
  levels: { warnAt: number; critAt: number };
  /** One for each `data-text` of the markup. */
  texts: ((g: GuestResource) => string)[];
}
/** The markup of a row's figures, with a `role=meter` for each, and what goes into it. */
export interface FigureShape {
  copy: () => DocumentFragment;
  figures: Figure[];
}

const cpu = (g: GuestResource) => g.cpu;
const mem = (g: GuestResource) => ratio(g.mem, g.maxmem);
const bar = (fill: string) => `h-full rounded-full ${fill}`;
/** What most bars look like is in the markup, and need not be written. */
const USUAL = bar(meterLook(0).fill);
const meter = (className: string, label = "") =>
  `<div role="meter" aria-label="${label}" aria-valuemin="0" aria-valuemax="100" class="overflow-hidden rounded-full bg-track h-1 ${className}"><div class="${USUAL}"></div></div>`;

const mini = (label: string, width: string) =>
  `<div class="${width}"><div class="flex items-baseline justify-between gap-1 leading-none"><span class="text-10 font-medium text-fg-3">${label}</span><span data-text class="num text-11 font-medium text-fg"></span></div>${meter("mt-1 w-full", label)}</div>`;
const rowShape = (width: string, memText: Figure["texts"][0]): FigureShape => ({
  copy: template(mini("CPU", width) + mini("MEM", width)),
  figures: [
    { value: cpu, levels: CPU_LEVELS, texts: [(g) => formatPercent(g.cpu)] },
    { value: mem, levels: MEM_LEVELS, texts: [memText] },
  ],
});
/** Both, one above the other: a phone row. */
export const ROW_FIGURES = rowShape("w-[58px] sm:w-[68px]", (g) => formatPercent(mem(g)));
/** Sorted by memory: the bytes it uses, which is what the order goes by. */
export const ROW_FIGURES_BYTES = rowShape("w-[76px]", (g) => formatBytes(g.mem));

const PERCENT = "num w-10 shrink-0 text-right";
/** The table's CPU cell. */
export const cpuCell = (meterClass: string): FigureShape => ({
  copy: template(`${meter(`shrink-0 ${meterClass}`)}<span data-text class="${PERCENT}"></span>`),
  figures: [{ label: (g) => `CPU of ${guestName(g)}`, value: cpu, levels: CPU_LEVELS, texts: [(g) => formatPercent(g.cpu)] }],
});
/** The table's memory cell. `bytes` takes the percentage's place while the column is too narrow for the
 *  text with both. */
export const memCell = (meterClass: string, textClass: string, bytes?: { narrow: string; wide: string }): FigureShape => ({
  copy: template(
    `${meter(`shrink-0 ${meterClass}`)}${bytes ? `<span data-text class="num w-14 shrink-0 whitespace-nowrap text-right ${bytes.narrow}"></span>` : ""}<span data-text class="${PERCENT} ${bytes?.wide ?? ""}"></span><span data-text class="num hidden truncate text-fg-3 ${textClass}"></span>`,
  ),
  figures: [
    {
      label: (g) => `Memory of ${guestName(g)}`,
      value: mem,
      levels: MEM_LEVELS,
      texts: [...(bytes ? [(g: GuestResource) => formatBytes(g.mem)] : []), (g) => formatPercent(mem(g)), (g) => formatBytesPair(g.mem, g.maxmem)],
    },
  ],
});

interface FiguresElement extends HTMLElement {
  shape: FigureShape;
  guest: GuestResource;
}
declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      /** CPU and memory of a running guest, in a list that may have a thousand. Every row has its
       *  figures in the page, and a poll moves them all: written here, each costs what the browser
       *  needs for a changed text, and React goes through no row. */
      "guest-figures": ClassAttributes<HTMLElement> & HTMLAttributes<HTMLElement> & { shape: FigureShape; guest: GuestResource };
    }
  }
}

// Not in the tests, which have no DOM.
if (typeof customElements !== "undefined" && !customElements.get("guest-figures"))
  customElements.define(
    "guest-figures",
    class extends HTMLElement implements FiguresElement {
      #shape?: FigureShape;
      #guest?: GuestResource;
      #meters: HTMLElement[] = [];
      #texts: Text[] = [];
      /** What each figure shows, so that only what changed is written. */
      #shown: { label: string; look: string; fill: string; texts: string[] }[] = [];
      get shape() {
        return this.#shape!;
      }
      set shape(shape) {
        this.#shape = shape;
        this.replaceChildren(shape.copy());
        this.#meters = [...this.querySelectorAll<HTMLElement>("[role=meter]")];
        this.#texts = [...this.querySelectorAll("[data-text]")].map((e) => e.appendChild(new Text()));
        this.#shown = shape.figures.map(() => ({ label: "", look: "", fill: USUAL, texts: [] }));
        this.#write();
      }
      get guest() {
        return this.#guest!;
      }
      set guest(guest) {
        if (guest === this.#guest) return;
        this.#guest = guest;
        this.#write();
      }
      #write() {
        const g = this.#guest;
        if (!g || !this.#shape) return;
        let text = 0;
        this.#shape.figures.forEach(({ label, value, levels, texts }, i) => {
          const shown = this.#shown[i]!;
          const meter = this.#meters[i]!;
          const look = meterLook(value(g), levels.warnAt, levels.critAt);
          const name = label?.(g) ?? "";
          if (shown.label !== name) meter.setAttribute("aria-label", (shown.label = name));
          if (shown.look !== look.text) {
            meter.setAttribute("aria-valuetext", (shown.look = look.text));
            if (look.now === undefined) meter.removeAttribute("aria-valuenow");
            else meter.setAttribute("aria-valuenow", String(look.now));
            (meter.firstElementChild as HTMLElement).style.width = look.width;
          }
          const fill = bar(look.fill);
          if (shown.fill !== fill) meter.firstElementChild!.className = shown.fill = fill;
          texts.forEach((words, j) => {
            const now = words(g);
            if (shown.texts[j] !== now) this.#texts[text]!.data = shown.texts[j] = now;
            text++;
          });
        });
      }
    },
  );

/** Writes the figures of this answer into the rows of `list`. */
export function writeFigures(list: HTMLElement, guests: readonly GuestResource[]): void {
  const now = new Map(guests.map((g) => [g.id, g]));
  for (const figures of list.getElementsByTagName("guest-figures") as HTMLCollectionOf<FiguresElement>) {
    const guest = now.get(figures.guest.id);
    if (guest) figures.guest = guest;
  }
}
