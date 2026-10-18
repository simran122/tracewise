import { useNavigate } from "@tanstack/react-router";
import type { ReactElement } from "react";
import {
  useDismissHealthNotice,
  useHealthNotices,
  useStartSelfHeal,
} from "../shared/api/queries.js";
import { Button } from "../shared/ui/Button.js";
import { Icon } from "../shared/ui/Icon.js";

/** App-wide notices about Tracewise itself (e.g. a crash), shown until you dismiss them. */
export const HealthBanner = (): ReactElement | null => {
  const notices = useHealthNotices().data ?? [];
  const dismiss = useDismissHealthNotice();
  const selfHeal = useStartSelfHeal();
  const navigate = useNavigate();
  if (notices.length === 0) return null;
  const heal = (): void => {
    selfHeal.mutate(undefined, {
      onSuccess: (run) => {
        void navigate({ to: "/runs/$runId", params: { runId: run.id }, search: { tab: "conversation" } });
      },
    });
  };
  return (
    <div className="health-banners">
      {notices.map((notice, index) => (
        <div key={notice.id} className="health-banner" role="status">
          <Icon name="triangle-alert" size={16} />
          <span className="grow">{notice.detail}</span>
          {index === 0 ? (
            <Button size="sm" icon="wrench" busy={selfHeal.isPending} onClick={heal}>
              Run Self-heal
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            icon="x"
            aria-label="Dismiss"
            busy={dismiss.isPending}
            onClick={() => {
              dismiss.mutate(notice.id);
            }}
          />
        </div>
      ))}
    </div>
  );
};
