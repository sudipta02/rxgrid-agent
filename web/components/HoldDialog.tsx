"use client";
/**
 * Layer L8: the human Confirm step for create_hold. The agent can only PROPOSE a hold; nothing
 * is placed until the signed-in person presses Confirm here and the backend calls the User
 * Gateway with their token. The dialog can't be dismissed without an answer (Escape and
 * outside presses are cancelled), so a hold is never left half-decided by accident.
 */
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";
import { holdRows, isRestricted } from "./format";

export function HoldDialog(props: {
  hold?: Record<string, unknown>;
  role?: string;
  onAnswer(approve: boolean): void;
}) {
  const { hold } = props;
  const restricted = hold ? isRestricted(hold) : false;
  return (
    <AlertDialog
      open={!!hold}
      onOpenChange={(open, details) => {
        if (open) return;
        const v = details.returnValue;
        if (details.reason === "close-press" && (v === "confirm" || v === "decline")) props.onAnswer(v === "confirm");
        else details.cancel();
      }}
    >
      <AlertDialogBackdrop className="rx-backdrop" />
      <AlertDialogContent className="rx-dialog">
        <div data-slot="stack">
          <AlertDialogTitle>Place this hold request?</AlertDialogTitle>
          <AlertDialogDescription>
            The agent prepared this request. Nothing is reserved until you confirm. The source pharmacy then accepts or
            rejects it.
          </AlertDialogDescription>
        </div>
        {hold && (
          <dl className="rx-hold-fields">
            {holdRows(hold).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        )}
        {restricted && (
          <p className="rx-note rx-note-warn">
            Schedule {String(hold?.schedule)} medicine: only a pharmacist&apos;s sign-in can transfer it
            {props.role === "pharmacist" ? "." : ". You're signed in as staff, so the policy will refuse it."}
          </p>
        )}
        <p className="rx-note">Limits: at most 50 units and ₹10,000 per request, within your pharmacy&apos;s daily cap.</p>
        <div data-slot="row" className="rx-dialog-actions">
          <AlertDialogClose value="decline">Decline</AlertDialogClose>
          <AlertDialogClose value="confirm" data-variant="solid">
            Confirm hold
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
