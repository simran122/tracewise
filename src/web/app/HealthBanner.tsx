import type { ReactElement } from "react";
import { useDismissHealthNotice, useHealthNotices } from "../shared/api/queries.js";
import { Button } from "../shared/ui/Button.js";
import { Icon } from "../shared/ui/Icon.js";

/** App-wide notices about Tracewise itself (e.g. a crash), shown until you dismiss them. */
export const HealthBanner = (): ReactElement | null => {
  const notices = useHealthNotices().data ?? [];
  const dismiss = useDismissHealthNotice();
  if (notices.length === 0) return null;
  return (
    <div className="health-banners">
      {notices.map((notice) => (
        <div key={notice.id} className="health-banner" role="status">
          <Icon name="triangle-alert" size={16} />
          <span className="grow">{notice.detail}</span>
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
