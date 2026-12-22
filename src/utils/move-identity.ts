// How a move into Trash or Drafts tells whether the folder already holds a message. Proton Bridge deletes a message for
// good when it is given a second copy of it there, so whatever cannot be told apart is not moved.

export interface MoveIdentity {
  /** Message-ID, when the message has one. */
  id?: string;
  /** Size and internal date: the same message in two folders has both in common. */
  stamp?: string;
  /** Stamp, subject and sender: what identifies a message that has no Message-ID. */
  print?: string;
}

export function identityOf(message: { envelope?: { messageId?: string; subject?: string; from?: Array<{ address?: string }> }; size?: number; internalDate?: Date | string }): MoveIdentity {
  const { envelope, size } = message;
  const time = message.internalDate ? new Date(message.internalDate).getTime() : NaN;
  const stamp = typeof size === "number" && !Number.isNaN(time) ? `${size}|${time}` : undefined;
  return {
    id: envelope?.messageId || undefined,
    stamp,
    print: stamp && envelope ? JSON.stringify([stamp, envelope.subject ?? "", envelope.from?.[0]?.address?.toLowerCase() ?? ""]) : undefined,
  };
}

/** The names a message goes by while a move of it has no known outcome. */
export const identityKeys = ({ id, print }: MoveIdentity): string[] => [...(id ? [`id:${id}`] : []), ...(print ? [`print:${print}`] : [])];

export class HeldMessages {
  private readonly ids = new Map<string, Set<string>>();
  private readonly prints = new Set<string>();
  private readonly printsWithoutId = new Set<string>();
  private readonly stamps = new Set<string>();
  private readonly stampsWithoutEnvelope = new Set<string>();

  add({ id, stamp, print }: MoveIdentity): void {
    if (id) this.ids.set(id, (this.ids.get(id) ?? new Set()).add(stamp ?? ""));
    if (print) {
      this.prints.add(print);
      if (!id) this.printsWithoutId.add(print);
    }
    if (stamp) {
      this.stamps.add(stamp);
      if (!print) this.stampsWithoutEnvelope.add(stamp);
    }
  }

  /** "same": this message is held. "unconfirmed": it may be, so it must not be added, nor be reported as there. */
  match({ id, stamp, print }: MoveIdentity): "same" | "unconfirmed" | undefined {
    const sameId = id ? this.ids.get(id) : undefined;
    if (sameId) return stamp && sameId.has(stamp) ? "same" : "unconfirmed";
    if (!stamp) return id ? undefined : "unconfirmed";
    if (this.stampsWithoutEnvelope.has(stamp) || (!print && this.stamps.has(stamp))) return "unconfirmed";
    // Two different Message-IDs are two messages: a print only settles it when one side has none.
    return print && (id ? this.printsWithoutId : this.prints).has(print) ? "same" : undefined;
  }
}
