import { Spinner } from "@rakazo/ui-web";
import { ChevronRight, Send } from "lucide-react";
import { lazy, Suspense, useState } from "react";

const TelegramSettings = lazy(() => import("./TelegramSettings"));

export function TelegramSettingsRow({ botId }: { botId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        className="flex min-h-12 w-full items-center gap-2 rounded-md text-left text-body hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen(true)}
      >
        <Send className="size-4 text-muted-foreground" aria-hidden="true" />
        <span className="flex-1">Telegram</span>
        <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
      </button>
      {open ? (
        <Suspense fallback={<Spinner className="size-4" />}>
          <TelegramSettings key={botId} botId={botId} close={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
}
