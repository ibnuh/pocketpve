import { SquareTerminal, Star } from "lucide-react";
import { memo, useCallback, useMemo } from "react";
import { useNavigate } from "react-router";
import { openAlertUrl } from "../../lib/alerts.ts";
import { favouriteKey, isGone, toggle, useFavourites, type Favourite } from "../../lib/favourites.ts";
import { DASH, formatBytes, formatPercent } from "../../lib/format.ts";
import { GUEST_KIND, guestName, guestPath, isRunning } from "../../lib/guests.ts";
import { onHost, useCurrentHostId, useOverview, type Overview } from "../../lib/overview.ts";
import { isGuest } from "../../lib/pve-types.ts";
import type { ClusterResource } from "../../lib/pve-types.ts";
import { mutationBlock, useResources, useSession } from "../../lib/queries.ts";
import { Card, IconButton, ListRow, Meta, Section, StatusDot } from "../ui/index.ts";

/** What a row draws of its guest. The numbers as their text, so that one which looks the same is the same. */
interface Live {
  name?: string | undefined;
  status?: string | undefined;
  cpu: string;
  mem: string;
  template: boolean;
}

const liveOf = (g: { name?: string | undefined; status?: string | undefined; cpu?: number | undefined; mem?: number | undefined; template?: number | undefined } | undefined): Live | null =>
  g ? { name: g.name, status: g.status, cpu: formatPercent(g.cpu), mem: formatBytes(g.mem), template: !!g.template } : null;

/** `live` is null when the guest or its host gave no data. Props that compare equal, for `memo`. */
const FavouriteRow = memo(function FavouriteRow({
  fav,
  live,
  hostName,
  pending,
  gone,
  to,
  consoleTo,
  elsewhere,
}: {
  fav: Favourite;
  live: Live | null;
  hostName?: string;
  /** The data is still on its way. */
  pending: boolean;
  /** Its host answered without it: there is no screen left to unstar it on. */
  gone: boolean;
  to: string;
  consoleTo?: string | undefined;
  /** The paths name a host, which is switched to first. */
  elsewhere?: boolean;
}) {
  const navigate = useNavigate();
  const open = (path: string) => () => openAlertUrl(path, (p) => void navigate(p));
  const name = guestName({ type: fav.type, vmid: fav.vmid, name: live?.name });
  const running = !!live?.status && isRunning({ status: live.status });
  const kind = `${GUEST_KIND[fav.type].short} ${fav.vmid}`;
  const canConsole = !!consoleTo;
  const showConsole = running && !live?.template && canConsole;
  // Most favourites run: keep the button's place until the answer says.
  const holdConsole = pending && canConsole;
  return (
    <ListRow
      leading={live?.status ? <StatusDot status={live.status} /> : <StatusDot tone="off" status="unknown" />}
      title={name}
      subtitle={<span className="num"><Meta items={[hostName, kind, !live && !pending && (gone ? "no longer there" : "no data")]} /></span>}
      trailing={
        // A width of its own, so the numbers arriving move nothing left of them.
        <span className="num flex min-w-14 flex-col items-end text-13 leading-tight">
          <span>{running ? live?.cpu : DASH}</span>
          <span className="text-xs text-fg-2">{running ? live?.mem : (live?.status ?? DASH)}</span>
        </span>
      }
      chevron={!showConsole && !holdConsole && !gone}
      {...(elsewhere ? { onClick: open(to) } : { to })}
      action={
        gone ? (
          <IconButton label={`Remove ${name} from favourites`} icon={<Star size={19} className="fill-current text-accent" aria-hidden />} onClick={() => toggle(fav)} />
        ) : showConsole ? (
          <IconButton
            label={`Console of ${name}`}
            icon={<SquareTerminal size={19} aria-hidden />}
            {...(elsewhere ? { onClick: open(consoleTo!) } : { to: consoleTo! })}
          />
        ) : holdConsole ? (
          <span className="block size-touch" />
        ) : undefined
      }
    />
  );
});

/** Favourites of the selected host, from the shared resources poll. Nothing when there are none. */
export function HostFavourites() {
  const host = useCurrentHostId();
  const all = useFavourites();
  const mine = useMemo(() => all.filter((f) => f.host === host), [all, host]);
  // No favourites: do not subscribe the (empty) section to the resources poll.
  return mine.length ? <HostFavouritesLive mine={mine} /> : null;
}

/** `guests` is undefined while their host does not answer. */
const seenIn = (favourites: readonly Favourite[], guests: readonly (Parameters<typeof liveOf>[0] & { type: string; vmid: number })[] | undefined) =>
  favourites.map((f) => ({ live: liveOf(guests?.find((g) => g.type === f.type && g.vmid === f.vmid)), gone: isGone(f, guests) }));

function HostFavouritesLive({ mine }: { mine: Favourite[] }) {
  const q = useResources(useCallback((d: ClusterResource[]) => seenIn(mine, d.filter(isGuest)), [mine]));
  const me = useSession();

  return (
    <Section title="Favourites">
      <Card pad="none">
        {mine.map((fav, i) => {
          const seen = q.data?.[i];
          return (
            <FavouriteRow
              key={favouriteKey(fav)}
              fav={fav}
              live={seen?.live ?? null}
              pending={!q.data && !q.isError}
              gone={!!seen?.gone}
              to={guestPath(fav)}
              consoleTo={mutationBlock(me, fav.vmid, "console") ? undefined : `/console/${fav.type}/${fav.vmid}`}
            />
          );
        })}
      </Card>
    </Section>
  );
}

/** Favourites of every host, from the overview, each labelled with its host. */
export function AllFavourites() {
  const all = useFavourites();
  // No favourites: do not subscribe the (otherwise empty) section to the overview poll.
  return all.length ? <AllFavouritesLive favourites={all} /> : null;
}

/** One entry per favourite; null for one of a host the server no longer has: nothing to open. */
const favouritesIn = (favourites: Favourite[]) => (o: Overview) =>
  favourites.map((fav) => {
    const h = o.hosts.find((x) => x.id === fav.host);
    if (!h) return null;
    return { hostName: h.name, ...seenIn([fav], h.ok ? h.guestList : undefined)[0]! };
  });

function AllFavouritesLive({ favourites }: { favourites: Favourite[] }) {
  const q = useOverview({ select: useMemo(() => favouritesIn(favourites), [favourites]) });
  const me = useSession();
  const shown = favourites.flatMap((fav, i) => {
    const seen = q.data?.[i];
    return q.data && !seen ? [] : [{ fav, seen }];
  });
  if (!shown.length) return null;
  return (
    <Section title="Favourites">
      <Card pad="none">
        {shown.map(({ fav, seen }) => (
          <FavouriteRow
            key={favouriteKey(fav)}
            fav={fav}
            live={seen?.live ?? null}
            hostName={seen?.hostName ?? fav.host}
            pending={!q.data && !q.isError}
            gone={!!seen?.gone}
            to={onHost(guestPath(fav), fav.host)}
            consoleTo={mutationBlock(me, fav.vmid, "console") ? undefined : onHost(`/console/${fav.type}/${fav.vmid}`, fav.host)}
            elsewhere
          />
        ))}
      </Card>
    </Section>
  );
}
