import { Trans, useLingui } from "@lingui/react/macro";
import type { TelegramChange } from "@rakazo/chat-ui/telegram";
import { useTelegramSetup } from "@rakazo/chat-ui/telegram";
import { telegramIssue, telegramOptions } from "@rakazo/i18n/telegram";
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  FieldLabel,
  Input,
  OptionSelect,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, MoreHorizontal } from "lucide-react";
import { useId } from "react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Notice } from "../components/Notice";
import { useSave, useSpaceQueries } from "../lib/query/query";
import { SettingsCard, SwitchRow } from "../pages/shell/bots/bot-settings-sections";

export default function TelegramSettings({ botId, close }: { botId: string; close: () => void }) {
  const { t, i18n } = useLingui();
  const ids = useId();
  const query = useSpaceQueries().telegramClient.get.queryOptions({ input: { botId } });
  const state = useQuery({ ...query, refetchOnMount: "always" });
  const client = state.data;
  const setup = useTelegramSetup(botId, client, i18n.locale);
  const connect = useSave({
    sensitive: true,
    save: (_, rpc) => rpc.telegramClient.connect(setup.connect),
    stale: [query.queryKey],
    onSaved: setup.created,
    failed: t`Could not connect Telegram`,
  });
  const update = useSave({
    save: (action: TelegramChange, rpc) =>
      rpc.telegramClient.update({ botId, clientId: client!.id, action }),
    stale: [query.queryKey],
    onSaved: (_, action) => {
      setup.setConfirm(null);
      if (action.kind === "disconnect" || action.kind === "approve") setup.reset();
      if (action.kind === "profile") toast.success(t`Telegram profile updated`);
      if (action.kind === "refresh") toast.success(t`Connection checked`);
    },
    failed: t`Could not update Telegram`,
  });
  const busy = connect.pending || update.pending;
  const options = telegramOptions();
  const ask = setup.confirm;
  const issue = telegramIssue(client?.issue);
  const invite = setup.link;
  const review = client?.candidate;
  const openInTelegram = (url: string) => window.open(url, "_blank", "noopener,noreferrer");
  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto max-[360px]:p-4 sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>Telegram</DialogTitle>
          </DialogHeader>
          {state.isPending ? (
            <p className="text-body text-muted-foreground">
              <Trans>Loading…</Trans>
            </p>
          ) : state.isError ? (
            <Button variant="secondary" onClick={() => void state.refetch()}>
              <Trans>Retry</Trans>
            </Button>
          ) : !client || setup.replacing ? (
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!busy && setup.token.trim()) connect.run();
              }}
            >
              <Field>
                <div className="flex items-center justify-between">
                  <FieldLabel htmlFor={ids}>
                    <Trans>Bot token</Trans>
                  </FieldLabel>
                  <a
                    className="inline-flex items-center gap-1 text-body text-muted-foreground hover:underline"
                    href="https://t.me/BotFather"
                    target="_blank"
                    rel="noreferrer"
                  >
                    BotFather <ArrowUpRight className="size-3.5" />
                  </a>
                </div>
                <Input
                  id={ids}
                  type="password"
                  value={setup.token}
                  autoComplete="new-password"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setup.setToken(e.target.value)}
                />
              </Field>
              {setup.replacing ? (
                <p className="text-body text-muted-foreground">
                  <Trans>
                    Replacing the token disconnects this bot and its groups. Pair again to resume.
                  </Trans>
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                {setup.replacing ? (
                  <Button type="button" variant="ghost" onClick={setup.reset} disabled={busy}>
                    <Trans>Cancel</Trans>
                  </Button>
                ) : null}
                <Button type="submit" disabled={busy || !setup.token.trim()}>
                  {setup.replacing ? t`Replace token` : t`Connect`}
                </Button>
              </div>
            </form>
          ) : (
            <>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate font-medium">@{client.username}</p>
                  <p className="truncate text-body text-muted-foreground">
                    {client.ownerName ?? t`Waiting for pairing`}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {setup.connected ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openInTelegram(`https://t.me/${client.username}`)}
                    >
                      <Trans>Open Telegram</Trans>
                    </Button>
                  ) : null}
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          size="icon"
                          variant="ghost"
                          disabled={busy}
                          aria-label={t`More actions`}
                        />
                      }
                    >
                      <MoreHorizontal className="size-4" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => update.run({ kind: "refresh" })}>
                        <Trans>Check connection</Trans>
                      </DropdownMenuItem>
                      {setup.connected ? (
                        <DropdownMenuItem onClick={() => setup.setConfirm({ kind: "profile" })}>
                          <Trans>Sync name and photo</Trans>
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem onClick={() => setup.setReplacing(true)}>
                        <Trans>Replace token</Trans>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={() => setup.setConfirm({ kind: "disconnect" })}
                      >
                        <Trans>Disconnect</Trans>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
              {issue ? (
                <Notice tone={client.issue === "offline" ? "warning" : "error"}>{issue}</Notice>
              ) : null}
              {review ? (
                <div className="flex flex-col gap-3">
                  <div className="rounded-xl bg-muted/50 p-4 text-center">
                    <p className="break-words font-medium">{review.name}</p>
                    <p className="my-3 font-mono text-heading2 tracking-widest">{review.code}</p>
                    <p className="text-body text-muted-foreground">
                      <Trans>Only pair if this code matches your private Telegram chat.</Trans>
                    </p>
                  </div>
                  <Button
                    disabled={busy}
                    onClick={() => update.run({ kind: "approve", code: review.code })}
                  >
                    <Trans>Pair my account</Trans>
                  </Button>
                  <Button variant="ghost" disabled={busy} onClick={() => connect.run()}>
                    <Trans>Get a new link</Trans>
                  </Button>
                </div>
              ) : !setup.connected ? (
                <div className="flex flex-col gap-3">
                  {invite ? (
                    <>
                      <Button onClick={() => openInTelegram(invite)}>
                        <Trans>Open Telegram</Trans>
                      </Button>
                      <p className="text-body text-muted-foreground">
                        <Trans>
                          Press Start in Telegram, then come back to check the code. The link
                          expires in five minutes.
                        </Trans>
                      </p>
                    </>
                  ) : null}
                  <Button
                    disabled={busy}
                    variant={invite ? "ghost" : "default"}
                    onClick={() => connect.run()}
                  >
                    <Trans>Get a new link</Trans>
                  </Button>
                </div>
              ) : (
                <SettingsCard>
                  <SwitchRow
                    id={`${ids}-detail`}
                    label={<Trans>Full activity</Trans>}
                    checked={client.detailed}
                    disabled={busy}
                    onChange={(detailed) => update.run(setup.preferences({ detailed }))}
                  />
                  <SwitchRow
                    id={`${ids}-silent`}
                    label={<Trans>Silent notifications</Trans>}
                    checked={client.muted}
                    disabled={busy}
                    onChange={(muted) => update.run(setup.preferences({ muted }))}
                  />
                  <Field orientation="horizontal" className="min-h-12 justify-between gap-3">
                    <FieldLabel
                      className="shrink-0 font-normal text-foreground"
                      htmlFor={`${ids}-voice`}
                    >
                      <Trans>Voice replies</Trans>
                    </FieldLabel>
                    <OptionSelect
                      id={`${ids}-voice`}
                      className="min-w-0 w-auto max-w-[62%]"
                      options={options.voice}
                      value={client.voice}
                      disabled={busy}
                      onValueChange={(voice) => update.run(setup.preferences({ voice }))}
                    />
                  </Field>
                  <Field orientation="horizontal" className="min-h-12 justify-between gap-3">
                    <FieldLabel
                      className="shrink-0 font-normal text-foreground"
                      htmlFor={`${ids}-language`}
                    >
                      <Trans>Menu language</Trans>
                    </FieldLabel>
                    <OptionSelect
                      id={`${ids}-language`}
                      className="min-w-0 w-auto max-w-[62%]"
                      options={options.language}
                      value={client.language}
                      disabled={busy}
                      onValueChange={(language) => update.run(setup.preferences({ language }))}
                    />
                  </Field>
                </SettingsCard>
              )}
              {client.groups.map((group) => (
                <div className="flex items-center justify-between gap-2 text-body" key={group.id}>
                  <span className="truncate">
                    {group.name}
                    {group.paused ? t` (paused)` : ""}
                  </span>
                  <Button
                    size="sm"
                    variant="destructive-secondary"
                    disabled={busy}
                    onClick={() =>
                      setup.setConfirm({ kind: "unlinkGroup", groupId: group.id, name: group.name })
                    }
                  >
                    <Trans>Unlink</Trans>
                  </Button>
                </div>
              ))}
            </>
          )}
        </DialogContent>
      </Dialog>
      {ask ? (
        <ConfirmDialog
          title={
            ask.kind === "profile"
              ? t`Update the public Telegram name and photo?`
              : ask.kind === "disconnect"
                ? t`Disconnect Telegram?`
                : t`Unlink ${ask.name}?`
          }
          description={
            ask.kind === "profile"
              ? t`Anyone who finds the Telegram bot can see its name and photo.`
              : t`New messages will stop syncing. Existing chats will stay.`
          }
          variant={ask.kind === "profile" ? "default" : "destructive"}
          confirmLabel={
            ask.kind === "profile"
              ? t`Update`
              : ask.kind === "disconnect"
                ? t`Disconnect`
                : t`Unlink`
          }
          onCancel={() => setup.setConfirm(null)}
          busy={busy}
          onConfirm={() => update.run(ask)}
        />
      ) : null}
    </>
  );
}
