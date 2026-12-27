import { useLingui } from "@lingui/react/macro";
import type { Artifact } from "@rakazo/contracts";
import { OptionSelect } from "@rakazo/ui-web";
import { useContext } from "react";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { TelegramChatContext } from "../../telegram/chat-context";
import { TelegramFileButton } from "../../telegram/TelegramFileButton";

export function ArtifactVersionActions({
  artifact,
  versions,
  selectedId,
  onSelect,
}: {
  artifact?: Artifact;
  versions: Artifact[] | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const { t } = useLingui();
  const chat = useContext(TelegramChatContext);
  const share = chat && artifact && !artifact.groupId && artifact.botId === chat.botId;
  const picker = versions && versions.length > 1 && selectedId;
  if (!picker && !share) return null;
  return (
    <div className="order-last flex min-w-0 basis-full items-center gap-2 lg:contents">
      {picker ? (
        <OptionSelect
          aria-label={t`Version`}
          className="min-w-0 flex-1 text-body-sm lg:w-auto lg:flex-none"
          value={selectedId}
          options={versions.map((entry) => ({
            value: entry.id,
            label: `v${entry.version} (${formatRelativeTime(entry.createdAt)})`,
          }))}
          onValueChange={onSelect}
        />
      ) : null}
      {share ? <TelegramFileButton key={artifact.id} chat={chat} artifactId={artifact.id} /> : null}
    </div>
  );
}
