import { useLingui } from "@lingui/react/macro";
import type { ConnectionPrompt, TelegramChange } from "@rakazo/chat-ui/telegram";
import { useTelegramSetup } from "@rakazo/chat-ui/telegram";
import { telegramConfirmation, telegramIssue, telegramOptions } from "@rakazo/i18n/telegram";
import { useState } from "react";
import { Alert, Linking } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
  SettingsSwitch,
} from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

export function TelegramSettings({ botId }: { botId: string }) {
  const { t, i18n } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const read = rpcQuery("telegramClient/get", { botId });
  const state = useScreenQuery(read);
  const client = state.data;
  const setup = useTelegramSetup(botId, client, i18n.locale);
  const update = useSave({
    save: (action: TelegramChange, send) =>
      send("telegramClient/update", { botId, clientId: client!.id, action }),
    stale: [read.queryKey],
    onSaved: (_, action) => {
      if (action.kind === "disconnect" || action.kind === "approve") setup.reset();
      if (action.kind === "profile") Alert.alert(t`Telegram profile updated`);
      if (action.kind === "refresh") Alert.alert(t`Connection checked`);
    },
    onFailed: (err) => Alert.alert(t`Could not update Telegram`, errorText(err)),
  });
  const connect = useSave({
    sensitive: true,
    save: (rePair: boolean, send) => send("telegramClient/connect", setup.connect(rePair)),
    stale: [read.queryKey],
    onSaved: setup.created,
    onFailed: (err) => Alert.alert(t`Could not connect Telegram`, errorText(err)),
  });
  const busy = connect.pending || update.pending;
  const options = telegramOptions();
  const review = setup.review;
  function confirm(action: ConnectionPrompt) {
    const { title, description, confirmLabel } = telegramConfirmation(action);
    Alert.alert(title, description, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: confirmLabel,
        style: action.kind === "profile" ? "default" : "destructive",
        onPress: () => (action.kind === "rePair" ? connect.run(true) : update.run(action)),
      },
    ]);
  }
  const open = (url: string) =>
    void Linking.openURL(url).catch(() => Alert.alert(t`Could not open Telegram`));
  return (
    <SettingsGroup footer={expanded ? (telegramIssue(client?.issue) ?? undefined) : undefined}>
      <SettingsRow
        title="Telegram"
        value={client ? `@${client.username}` : t`Connect`}
        chevron={expanded ? "down" : "right"}
        onPress={() => {
          setup.reset();
          setExpanded(!expanded);
        }}
      />
      {!expanded ? null : state.isError ? (
        <SettingsRow title={t`Retry`} onPress={() => void state.refetch()} tinted />
      ) : state.isPending ? (
        <SettingsRow title={t`Loading…`} />
      ) : !client || setup.replacing ? (
        <SettingsInputRow
          key="token"
          accessibilityLabel={t`Bot token`}
          placeholder={t`Bot token`}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="none"
          value={setup.token}
          onChangeText={setup.setToken}
          editable={!busy}
        />
      ) : null}
      {expanded && !state.isError && !state.isPending && (!client || setup.replacing) ? (
        <SettingsRow
          key="connect"
          title={setup.replacing ? t`Replace token` : t`Connect`}
          detail={
            setup.replacing
              ? t`Replacing the token disconnects this bot and its groups. Pair again to resume.`
              : undefined
          }
          disabled={busy || !setup.token.trim()}
          tinted
          onPress={() => connect.run(false)}
        />
      ) : null}
      {expanded && setup.replacing ? (
        <SettingsRow title={t`Cancel`} onPress={setup.reset} disabled={busy} />
      ) : null}
      {expanded && !client ? (
        <SettingsRow title="BotFather" tinted onPress={() => open("https://t.me/BotFather")} />
      ) : null}
      {expanded && client && !setup.replacing
        ? [
            review ? (
              <SettingsRow
                key="verify"
                title={review.name}
                value={review.code}
                detail={t`Only pair if this code matches your private Telegram chat.`}
              />
            ) : null,
            review ? (
              <SettingsRow
                key="approve"
                title={t`Pair my account`}
                tinted
                disabled={busy}
                onPress={() => update.run({ kind: "approve", code: review.code })}
              />
            ) : null,
            !review && (setup.connected || setup.link) ? (
              <SettingsRow
                key="open"
                title={t`Open Telegram`}
                tinted
                detail={
                  client.ownerName ??
                  t`Press Start in Telegram, then come back to check the code. The link expires in five minutes.`
                }
                onPress={() => open(setup.link ?? `https://t.me/${client.username}`)}
              />
            ) : null,
            !setup.connected ? (
              <SettingsRow
                key="new"
                title={t`Get a new link`}
                disabled={busy}
                onPress={() => connect.run(false)}
              />
            ) : null,
            setup.connected ? (
              <SettingsSwitch
                key="details"
                label={t`Full activity`}
                value={client.detailed}
                disabled={busy}
                onChange={(detailed) => update.run(setup.preferences({ detailed }))}
              />
            ) : null,
            setup.connected ? (
              <SettingsSwitch
                key="split"
                label={t`Split bot replies into bubbles`}
                value={client.splitReplies}
                disabled={busy}
                onChange={(splitReplies) => update.run(setup.preferences({ splitReplies }))}
              />
            ) : null,
            setup.connected ? (
              <SettingsSwitch
                key="silent"
                label={t`Silent notifications`}
                value={client.muted}
                disabled={busy}
                onChange={(muted) => update.run(setup.preferences({ muted }))}
              />
            ) : null,
            setup.connected ? (
              <MenuPicker
                key="voice"
                label={t`Voice replies`}
                choices={options.voice.map((o) => ({ key: o.value, label: o.label }))}
                disabled={busy}
                value={client.voice}
                onChange={(key) => {
                  const voice = options.voice.find((o) => o.value === key)?.value;
                  if (voice) update.run(setup.preferences({ voice }));
                }}
              />
            ) : null,
            setup.connected ? (
              <MenuPicker
                key="language"
                label={t`Menu language`}
                choices={options.language.map((o) => ({ key: o.value, label: o.label }))}
                disabled={busy}
                value={client.language}
                onChange={(key) =>
                  update.run(setup.preferences({ language: key === "zh" ? "zh" : "en" }))
                }
              />
            ) : null,
            ...client.groups.map((group) => (
              <SettingsRow
                key={group.id}
                title={group.name}
                detail={group.paused ? t`Paused` : undefined}
                value={t`Unlink`}
                onPress={() =>
                  confirm({ kind: "unlinkGroup", groupId: group.id, name: group.name })
                }
                disabled={busy}
              />
            )),
            <SettingsRow
              key="refresh"
              title={t`Check connection`}
              disabled={busy}
              onPress={() => update.run({ kind: "refresh" })}
            />,
            setup.connected ? (
              <SettingsRow
                key="profile"
                title={t`Sync name and photo`}
                disabled={busy}
                onPress={() => confirm({ kind: "profile" })}
              />
            ) : null,
            setup.connected ? (
              <SettingsRow
                key="re-pair"
                title={t`Pair again`}
                disabled={busy}
                onPress={() => confirm({ kind: "rePair" })}
              />
            ) : null,
            <SettingsRow
              key="replace"
              title={t`Replace token`}
              disabled={busy}
              onPress={() => setup.setReplacing(true)}
            />,
            <SettingsRow
              key="disconnect"
              title={t`Disconnect`}
              destructive
              disabled={busy}
              onPress={() => confirm({ kind: "disconnect" })}
            />,
          ]
        : null}
    </SettingsGroup>
  );
}
