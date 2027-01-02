import { useEffect, useState } from "react";
import type { ComponentType } from "react";

/**
 * A part of the frame whose code comes with its first use, and `Waiting` until then.
 *
 * Not `lazy()` in a `<Suspense>`: that shows the fallback even when the code is already here, and
 * React then keeps any fallback up for 300 ms. The login screen stood ready behind the splash.
 * A failed load ends up in the route's error boundary, and the next mount tries again.
 */
export function later<P extends object>(load: () => Promise<ComponentType<P>>, Waiting: ComponentType): ComponentType<P> {
  let loaded: ComponentType<P> | undefined;
  return function Later(props: P) {
    const [Part, setPart] = useState(() => loaded);
    const [failure, setFailure] = useState<{ error: unknown }>();
    useEffect(() => {
      if (loaded) return setPart(() => loaded);
      let mounted = true;
      load().then(
        (part) => {
          loaded = part;
          if (mounted) setPart(() => part);
        },
        (error: unknown) => {
          if (mounted) setFailure({ error });
        },
      );
      return () => {
        mounted = false;
      };
    }, []);
    if (failure) throw failure.error;
    return Part ? <Part {...props} /> : <Waiting />;
  };
}
