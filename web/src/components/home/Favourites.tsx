import { SquareTerminal, Star } from "lucide-react";
import { useMemo } from "react";
import { useNavigate } from "react-router";
import { openAlertUrl } from "../../lib/alerts.ts";
import { favouriteKey, isGone, toggle, useFavourites, type Favourite } from "../../lib/favourites.ts";
import { DASH, formatBytes, formatPercent } from "../../lib/format.ts";
import { GUEST_KIND, guestName, guestPath, isRunning } from "../../lib/guests.ts";
import { onHost, useCurrentHostId, useOverview } from "../../lib/overview.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { Card, IconButton, ListRow, Meta, Section, StatusDot } from "../ui/index.ts";

/** What a favourite row shows; `live` is undefined when the guest or its host gave no data. */
interface Row {
  fav: Favourite;
  hostName?: string;
  live?: { name?: string; status?: string; cpu?: number; mem?: number; template?: number };
  /** The data is still on its way. */
  pending: boolean;
  /** Its host answered without it: there is no screen left to unstar it on. */
  gone?: boolean;
}

function FavouriteRow({
  row,
  to,
  onOpen,
  consoleTo,
  onConsole,
}: {
  row: Row;
  to?: string;
  onOpen?: () => void;
  consoleTo?: string;
  onConsole?: () => void;
}) {
  const { fav, live, hostName, pending, gone } = row;
  const name = guestName({ type: fav.type, vmid: fav.vmid, name: live?.name });
  const running = !!live?.status && isRunning({ status: live.status });
  const kind = `${GUEST_KIND[fav.type].short} ${fav.vmid}`;
  const canConsole = !!(consoleTo || onConsole);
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
          <span>{running ? formatPercent(live?.cpu) : DASH}</span>
          <span className="text-xs text-fg-2">{running ? formatBytes(live?.mem) : (live?.status ?? DASH)}</span>
        </span>
      }
      chevron={!showConsole && !holdConsole && !gone}
      to={to}
      onClick={onOpen}
      action={
        gone ? (
          <IconButton label={`Remove ${name} from favourites`} icon={<Star size={19} className="fill-current text-accent" aria-hidden />} onClick={() => toggle(fav)} />
        ) : showConsole ? (
          <IconButton
            label={`Console of ${name}`}
            icon={<SquareTerminal size={19} aria-hidden />}
            {...(consoleTo ? { to: consoleTo } : { onClick: onConsole })}
          />
        ) : holdConsole ? (
          <span className="block size-touch" />
        ) : undefined
      }
    />
  );
}

/** Favourites of the selected host, from the shared resources poll. Nothing when there are none. */
export function HostFavourites() {
  const host = useCurrentHostId();
  const all = useFavourites();
  const mine = useMemo(() => all.filter((f) => f.host === host), [all, host]);
  // No favourites: do not subscribe the (empty) section to the resources poll.
  return mine.length ? <HostFavouritesLive mine={mine} /> : null;
}

function HostFavouritesLive({ mine }: { mine: Favourite[] }) {
  const q = useGuests();
  const guests = q.data;
  const me = useSession();

  return (
    <Section title="Favourites">
      <Card pad="none">
        {mine.map((fav) => {
          const g = guests?.find((x) => x.type === fav.type && x.vmid === fav.vmid);
          const pending = !guests && !q.isError;
          const row: Row = g
            ? { fav, pending, live: { name: g.name, status: g.status, cpu: g.cpu, mem: g.mem, template: g.template } }
            : { fav, pending, gone: isGone(fav, guests) };
          const consoleBlocked = !!mutationBlock(me, fav.vmid, "console");
          const consolePath = `/console/${fav.type}/${fav.vmid}`;
          return (
            <FavouriteRow
              key={favouriteKey(fav)}
              row={row}
              to={guestPath(fav)}
              consoleTo={consoleBlocked ? undefined : consolePath}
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

function AllFavouritesLive({ favourites }: { favourites: Favourite[] }) {
  const q = useOverview();
  const overview = q.data;
  const me = useSession();
  const navigate = useNavigate();
  const hosts = new Map((overview?.hosts ?? []).map((h) => [h.id, h]));
  // A favourite of a host the server no longer has: nothing to open.
  const shown = overview ? favourites.filter((f) => hosts.has(f.host)) : favourites;
  if (!shown.length) return null;
  return (
    <Section title="Favourites">
      <Card pad="none">
        {shown.map((fav) => {
          const h = hosts.get(fav.host);
          const g = h?.ok ? h.guestList.find((x) => x.type === fav.type && x.vmid === fav.vmid) : undefined;
          const row: Row = { fav, pending: !overview && !q.isError, hostName: h?.name ?? fav.host, ...(g ? { live: g } : { gone: isGone(fav, h?.ok ? h.guestList : undefined) }) };
          const consoleBlocked = !!mutationBlock(me, fav.vmid, "console");
          const consolePath = `/console/${fav.type}/${fav.vmid}`;
          return (
            <FavouriteRow
              key={favouriteKey(fav)}
              row={row}
              onOpen={() => openAlertUrl(onHost(guestPath(fav), fav.host), (path) => void navigate(path))}
              onConsole={
                consoleBlocked
                  ? undefined
                  : () => openAlertUrl(onHost(consolePath, fav.host), (path) => void navigate(path))
              }
            />
          );
        })}
      </Card>
    </Section>
  );
}
