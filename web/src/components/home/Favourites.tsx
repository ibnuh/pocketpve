import { SquareTerminal } from "lucide-react";
import { useEffect, useMemo } from "react";
import { useNavigate } from "react-router";
import { openAlertUrl } from "../../lib/alerts.ts";
import { favouriteKey, rememberName, useFavourites, type Favourite } from "../../lib/favourites.ts";
import { DASH, formatBytes, formatPercent } from "../../lib/format.ts";
import { GUEST_KIND, guestName, guestPath, isRunning } from "../../lib/guests.ts";
import { onHost, useCurrentHostId, useOverview } from "../../lib/overview.ts";
import { mutationBlock, useGuests, useSession } from "../../lib/queries.ts";
import { Card, IconButton, ListRow, Section, StatusDot } from "../ui/index.ts";

/** What a favourite row shows; `live` is undefined when the guest or its host gave no data. */
interface Row {
  fav: Favourite;
  hostName?: string;
  live?: { name?: string; status?: string; cpu?: number; mem?: number; template?: number };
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
  const { fav, live, hostName } = row;
  const name = guestName({ type: fav.type, vmid: fav.vmid, name: live?.name ?? fav.name });
  const running = !!live?.status && isRunning({ status: live.status });
  const kind = `${GUEST_KIND[fav.type].short} ${fav.vmid}`;
  const showConsole = running && !live?.template && !!(consoleTo || onConsole);
  return (
    <ListRow
      leading={live?.status ? <StatusDot status={live.status} /> : <StatusDot tone="off" status="unknown" />}
      title={name}
      subtitle={<span className="num">{hostName ? `${hostName} · ${kind}` : kind}{live ? "" : " · no data"}</span>}
      trailing={
        <span className="num flex flex-col items-end text-13 leading-tight">
          <span>{running ? formatPercent(live?.cpu) : DASH}</span>
          <span className="text-xs text-fg-2">{running ? formatBytes(live?.mem) : (live?.status ?? DASH)}</span>
        </span>
      }
      chevron={!showConsole}
      to={to}
      onClick={onOpen}
      action={
        showConsole ? (
          <IconButton
            label={`Console of ${name}`}
            icon={<SquareTerminal size={19} aria-hidden />}
            {...(consoleTo ? { to: consoleTo } : { onClick: onConsole })}
          />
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
  const guests = useGuests().data;
  const me = useSession();

  // Keep the remembered name current, so the row reads well while the host is down.
  useEffect(() => {
    for (const f of mine) {
      const g = guests?.find((x) => x.type === f.type && x.vmid === f.vmid);
      if (g?.name) rememberName(f, g.name);
    }
  }, [mine, guests]);

  return (
    <Section title="Favourites">
      <Card pad="none">
        {mine.map((fav) => {
          const g = guests?.find((x) => x.type === fav.type && x.vmid === fav.vmid);
          const row: Row = g ? { fav, live: { name: g.name, status: g.status, cpu: g.cpu, mem: g.mem, template: g.template } } : { fav };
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
  const overview = useOverview().data;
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
          const row: Row = { fav, hostName: h?.name ?? fav.host, ...(g ? { live: g } : {}) };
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
