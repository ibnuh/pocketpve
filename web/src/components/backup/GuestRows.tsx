import { useQueryClient } from "@tanstack/react-query";
import { CircleCheck, TestTube } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { ago, GuestCoverageTable, GuestMenu, guestState, kind, label } from "./CoverageTables.tsx";
import { DismissSheet } from "./DismissSheet.tsx";
import { TestBackupSheet } from "./TestBackup.tsx";
import type { TestTarget } from "./TestSheet.tsx";
import { errorMessage } from "../../lib/api.ts";
import { resultLine, resultShort, resultTone, useBackupTests, type TestResult } from "../../lib/backup-tests.ts";
import { excludedReason, filterGuests, setSkipped, type Coverage, type GuestCoverage, type GuestFilter } from "../../lib/backups.ts";
import { formatBytes, formatDateTime } from "../../lib/format.ts";
import { rememberCount, rememberedCount } from "../../lib/remembered.ts";
import { useDesk } from "../../lib/media.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { useRowFill } from "../../lib/row-fill.ts";
import { toast } from "../../lib/toast.ts";
import { BottomSheet, Button, Card, Chip, EmptyState, Gap, KeyValue, ListRow, Meta, Section, SkeletonRows, StatusDot, Switch } from "../ui/index.ts";

function GuestSheet({ g, onClose, c, tested, onTest }: { g: GuestCoverage | null; onClose: () => void; c: Coverage; tested: TestResult | undefined; onTest: (t: TestTarget) => void }) {
  const me = useSession();
  const client = useQueryClient();
  const [saving, setSaving] = useState(false);
  const skip = async (on: boolean) => {
    if (!g) return;
    setSaving(true);
    try {
      await setSkipped(client, [g], on);
    } catch (e) {
      toast("Could not save", { tone: "error", detail: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };
  if (!g) return <BottomSheet open={false} onClose={onClose} desktopMode="drawer" />;
  const failing = g.storages.flatMap((s) => {
    const disks = c.storages.filter((x) => x.storage === s).flatMap((x) => x.device?.disks ?? []);
    return [...new Set(disks.filter((d) => d.problems.length).map((d) => `${d.devpath.replace(/^\/dev\//, "")} (${s})`))];
  });
  return (
    <BottomSheet open onClose={onClose} title={label(g)} subtitle={`${kind(g)} on ${g.node}`} pad="none" desktopMode="drawer">
      <KeyValue
        className="border-y border-line"
        items={[
          { label: "Last backup", value: g.last ? `${formatDateTime(g.last.at)} (${ago(g.last.at)})` : g.unknown ? "Not known" : "None found" },
          g.unread && { label: "Not read", value: `Storage on ${g.node}, which is offline`, wrap: true },
          g.last && { label: "Size", value: formatBytes(g.last.size) },
          { label: "Backups", value: g.count ? <Meta items={[g.count, formatBytes(g.bytes)]} /> : g.unread ? "Not known" : "0" },
          { label: "Where", value: g.storages.join(", ") || "–", wrap: true },
          { label: "Copies", value: g.unread ? (g.copies ? `at least ${g.copies}` : "not known") : g.copies === 0 ? "none" : g.copies === 1 ? "one place only" : `${g.copies} places` },
          failing.length > 0 && { label: "Failing disk", value: failing.join(", ") },
          { label: "Jobs", value: g.jobs.length ? g.jobs.join(", ") : g.template ? "template" : g.jobUnknown ? "not known" : "none", mono: g.jobs.length > 0 },
          g.excludedBy.length > 0 && { label: "Excluded by", value: g.excludedBy.join(", "), mono: true },
          g.lastAttempt && {
            label: "Last attempt",
            value: (
              <Link to={`/tasks/${encodeURIComponent(g.lastAttempt.upid)}`} className="tap-area inline-block text-accent">
                {g.lastAttempt.ok ? "OK" : `Failed: ${g.lastAttempt.error ?? ""}`}<Gap />{ago(g.lastAttempt.at)}
              </Link>
            ),
            wrap: true,
          },
        ]}
      />
      {tested && (
        <p tabIndex={-1} data-testid="test-result" className={`num select-text px-gutter pt-3 text-13 leading-snug ${resultTone(tested)}`}>
          {resultLine(tested)}
          {g.last && tested.volid !== g.last.volid ? " (an older backup)" : ""}
        </p>
      )}
      {g.excludedVolumes.length > 0 && (
        <div className="px-gutter pt-4">
          <div className="mb-1.5 text-13 font-medium text-fg-2">Not in its backups</div>
          <ul className="space-y-1.5 text-13 leading-snug">
            {g.excludedVolumes.map((v) => (
              <li key={v.id}>
                <span className="font-mono">{v.id.split(":")[1] ?? v.id}</span> <span tabIndex={-1} className="select-text font-mono text-fg-2">{v.name}</span>
                <span className="text-warn"><Gap />{excludedReason(v.reason)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!g.template && (
        <Switch
          className="px-gutter pt-3"
          label="No backup needed"
          description="Stops backup warnings for this guest"
          checked={g.skipped}
          disabled={saving}
          onChange={(on) => void skip(on)}
        />
      )}
      <div className="space-y-2 px-gutter py-4">
        {g.last && (
          <Button
            full
            variant="primary"
            icon={<TestTube size={18} aria-hidden />}
            disabled={!!mutationBlock(me)}
            onClick={() => {
              onClose();
              onTest({ node: g.last!.node, volid: g.last!.volid });
            }}
          >
            Test newest backup
          </Button>
        )}
        {g.last && mutationBlock(me) && <p className="text-13 text-fg-2">{mutationBlock(me)}</p>}
        <Button full variant="secondary" to={`/guests/${g.type}/${g.vmid}?tab=backups`}>
          Backups of {label(g)}
        </Button>
      </div>
    </BottomSheet>
  );
}

/** A row's height with its usual two lines, and one for each line more, at the default text size. */
const ROW_PX = 61.5;
const ROW_CV = ["row-cv", "row-cv [--row-h:78.4px]", "row-cv [--row-h:96.3px]", "row-cv [--row-h:114.1px]"];

/** `age` and `test`: how long ago the last backup and its restore test were, in words: the row is
 *  drawn again when those change. */
const GuestRow = memo(function GuestRow({ g, tested, test, age, onOpen }: { g: GuestCoverage; tested: TestResult | undefined; test: string | undefined; age: string; onOpen: (g: GuestCoverage) => void }) {
  const { tone, flags, word } = guestState(g, tested);
  const oneCopy = g.singleCopy && !g.onDegradedOnly;
  return (
    <ListRow
      className={ROW_CV[+!!tested + +g.skipped + +!!flags.length]!}
      leading={<StatusDot tone={tone} status={word} />}
      title={label(g)}
      subtitle={
        <span className="num">
          <span className="block truncate">
            <Meta items={[kind(g), ...(g.last ? [age, oneCopy && "1 copy", g.last.storage] : [g.unknown ? "backups not read" : !g.skipped && "no backup"])]} />
          </span>
          {tested ? <span className={`block truncate ${resultTone(tested)}`}>{test}</span> : null}
          {g.skipped ? <span className="block truncate">no backup needed</span> : null}
          {flags.length ? <span className={`block truncate ${tone === "err" ? "text-err" : "text-warn"}`}>{flags.join(" · ")}</span> : null}
        </span>
      }
      chevron
      onClick={() => onOpen(g)}
    />
  );
});

export function GuestRows({ c, filter, setFilter, ageLimit }: { c: Coverage; filter: GuestFilter; setFilter: (f: GuestFilter) => void; ageLimit: ReactNode }) {
  const strip = useRef<HTMLDivElement>(null);
  // "Show them" picks a chip that may be scrolled out of the strip on a phone.
  useEffect(() => {
    const el = strip.current;
    const chip = el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (el && chip && el.scrollWidth > el.clientWidth) el.scrollTo?.({ left: chip.offsetLeft - (el.clientWidth - chip.offsetWidth) / 2 });
  }, [filter]);
  const [opened, setOpen] = useState<GuestCoverage | null>(null);
  const [menu, setMenu] = useState<GuestCoverage | null>(null);
  const desk = useDesk();
  const [dismiss, setDismiss] = useState(false);
  // As it is now: the sheet can change it.
  const open = opened && (c.guests.find((g) => g.vmid === opened.vmid && g.type === opened.type) ?? opened);
  const [test, setTest] = useState<TestTarget | null>(null);
  const tests = useBackupTests();
  const results = tests.data?.results;
  // A test result adds a line to its guest's row: the rows wait for them, or they would move.
  // Not on a first visit, nor where there were none last time: the rows are worth more then.
  const known = !tests.isPending || rememberedCount("testResults", 0) === 0;
  const resultCount = results?.length;
  useEffect(() => {
    if (resultCount !== undefined) rememberCount("testResults", resultCount);
  }, [resultCount]);
  const testOf = useMemo(() => {
    const byGuest = new Map<string, TestResult>();
    for (const r of results ?? []) if (!byGuest.has(`${r.type}/${r.vmid}`)) byGuest.set(`${r.type}/${r.vmid}`, r);
    return (g: Pick<GuestCoverage, "type" | "vmid">) => byGuest.get(`${g.type}/${g.vmid}`);
  }, [results]);
  const list = useMemo(() => filterGuests(c.guests, filter), [c.guests, filter]);
  const limit = useRowFill(desk ? 0 : list.length, ROW_PX);
  const counts = useMemo(
    () => ({ attention: filterGuests(c.guests, "attention").length, stale: c.summary.stale, nojob: c.summary.noJob, single: filterGuests(c.guests, "single").length }),
    [c.guests, c.summary],
  );
  const testNewest = useCallback((g: GuestCoverage) => g.last && setTest({ node: g.last.node, volid: g.last.volid }), []);

  return (
    <Section title="Guests" action={ageLimit}>
      <div ref={strip} className="no-scrollbar relative -mx-gutter mb-2.5 flex gap-1.5 overflow-x-auto px-gutter py-1">
        <Chip selected={filter === "all"} onClick={() => setFilter("all")} count={c.guests.length}>
          All
        </Chip>
        <Chip selected={filter === "attention"} onClick={() => setFilter("attention")} count={counts.attention}>
          Attention
        </Chip>
        <Chip selected={filter === "stale"} onClick={() => setFilter("stale")} count={counts.stale}>
          Old or none
        </Chip>
        <Chip selected={filter === "nojob"} onClick={() => setFilter("nojob")} count={counts.nojob}>
          No job
        </Chip>
        <Chip selected={filter === "single"} onClick={() => setFilter("single")} count={counts.single}>
          One copy
        </Chip>
        {(c.summary.skipped > 0 || filter === "skipped") && (
          <Chip selected={filter === "skipped"} onClick={() => setFilter("skipped")} count={c.summary.skipped}>
            No backup needed
          </Chip>
        )}
      </div>
      {filter === "nojob" && list.length > 0 && (
        <Button size="sm" className="mb-2.5" onClick={() => setDismiss(true)}>
          Dismiss
        </Button>
      )}
      {dismiss && <DismissSheet guests={list} onClose={() => setDismiss(false)} />}
      {desk && (!known || list.length > 0) ? (
        <GuestCoverageTable rows={known ? list : undefined} testOf={testOf} onOpen={setOpen} onMenu={setMenu} onTest={testNewest} />
      ) : (
      <Card pad="none">
        {!known ? (
          <SkeletonRows count={list.length} />
        ) : list.length === 0 ? (
          <EmptyState icon={<CircleCheck size={22} aria-hidden />} title="Nothing here" description="No guest matches this filter." />
        ) : (
          <>
            {list.slice(0, limit).map((g) => {
              const tested = testOf(g);
              return <GuestRow key={`${g.type}/${g.vmid}`} g={g} tested={tested} test={tested && resultShort(tested)} age={ago(g.last?.at)} onOpen={setOpen} />;
            })}
            {list.length > limit && <div aria-hidden style={{ height: (list.length - limit) * ROW_PX }} />}
          </>
        )}
      </Card>
      )}
      {desk && <GuestMenu g={menu} onClose={() => setMenu(null)} onOpen={setOpen} onTest={testNewest} />}
      <GuestSheet g={open} onClose={() => setOpen(null)} c={c} tested={open ? testOf(open) : undefined} onTest={setTest} />
      <TestBackupSheet target={test} onClose={() => setTest(null)} />
    </Section>
  );
}
