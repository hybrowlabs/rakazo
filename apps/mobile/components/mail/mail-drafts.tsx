import { useLingui } from "@lingui/react/macro";
import { virtualMailbox } from "@rakazo/chat-ui/hooks";
import type { MailMailboxDto, MailThreadDetailDto } from "@rakazo/contracts";
import { Alert, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { errorText } from "../../lib/api/user-error";
import { native, useThemedStyles } from "../../lib/native/native";
import { FormModalSheet } from "../native/form-modal-sheet";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup, SettingsInputRow } from "../settings/settings-group";
import { useMailCompose, useMailReplyController } from "./mail-draft-controller";

export function MailComposeSheet({
  mailbox,
  onClose,
}: {
  mailbox: MailMailboxDto;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const draft = useMailCompose(mailbox, onClose, (cause) =>
    Alert.alert(t`Mail`, errorText(cause, t`Could not send email`)),
  );
  const { to, setTo, subject, setSubject, text, setText, ready } = draft;
  const send = draft;
  return (
    <FormModalSheet
      title={t`New email`}
      subtitle={t`From: ${mailbox.address}`}
      confirmLabel={t`Send`}
      canConfirm={ready}
      busy={send.pending}
      onClose={onClose}
      onConfirm={() => {
        if (ready) send.submit();
      }}
      automaticallyAdjustKeyboardInsets
    >
      <SettingsGroup footer={virtualMailbox(mailbox) ? t`Internal mail only` : undefined}>
        <SettingsInputRow
          accessibilityLabel={t`To`}
          placeholder={t`To`}
          value={to}
          onChangeText={setTo}
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          editable={!send.pending}
        />
        <SettingsInputRow
          accessibilityLabel={t`Subject`}
          placeholder={t`Subject`}
          value={subject}
          onChangeText={setSubject}
          maxLength={500}
          editable={!send.pending}
        />
        <SettingsInputRow
          accessibilityLabel={t`Message`}
          placeholder={t`Message`}
          value={text}
          onChangeText={setText}
          multiline
          maxLength={20000}
          editable={!send.pending}
        />
      </SettingsGroup>
    </FormModalSheet>
  );
}

export function MailReplyBar({
  mailbox,
  detail,
}: {
  mailbox: MailMailboxDto | undefined;
  detail: MailThreadDetailDto;
}) {
  const { t } = useLingui();
  const insets = useSafeAreaInsets();
  const styles = useThemedStyles(createStyles);
  const reply = useMailReplyController(mailbox, detail, (cause) =>
    Alert.alert(t`Mail`, errorText(cause, t`Could not send email`)),
  );
  const send = reply;
  if (!reply.canReply) return null;
  const ready = reply.ready;
  return (
    <View style={[styles.replyBar, { paddingBottom: Math.max(12, insets.bottom) }]}>
      <TextInput
        style={styles.replyInput}
        value={reply.text}
        onChangeText={reply.change}
        placeholder={t`Reply to ${reply.address}…`}
        accessibilityLabel={t`Reply to ${reply.address}`}
        editable={!send.pending}
        multiline
        maxLength={20000}
      />
      <NativeActionButton
        label={t`Send`}
        fill={false}
        busy={send.pending}
        disabled={!ready}
        onPress={() => {
          if (ready) send.submit();
        }}
      />
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    replyBar: {
      flexDirection: "row",
      alignItems: "flex-end",
      gap: 8,
      padding: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    replyInput: {
      flex: 1,
      minHeight: 38,
      maxHeight: 110,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: native.groupedCell,
      color: native.label,
      fontSize: 15,
    },
  });
}
