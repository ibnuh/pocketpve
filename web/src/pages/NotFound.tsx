import { Compass } from "lucide-react";
import { Button, EmptyState, Page } from "../components/ui/index.ts";

export default function NotFound() {
  return (
    <Page title="Not found" back>
      <EmptyState
        icon={<Compass size={22} aria-hidden />}
        title="Nothing at this address"
        description="The link may be outdated."
        action={
          <Button variant="primary" to="/">
            Go home
          </Button>
        }
      />
    </Page>
  );
}
