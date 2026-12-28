import { useRef, useState } from "react";
import { formatObjectLink, type AddressableObjectLink } from "./objectLinks";

// The link field is shared by paste, navigation and clipboard feedback. A destination
// only describes the visible page. A refusal or completed copy can outlive that page.
type Feedback =
  | { kind: "pending" | "destination" | "refusal"; epoch: number }
  | { kind: "copy" };

export function useObjectLinkField() {
  const [input, setInput] = useState("");
  const [message, setMessage] = useState("");
  const [earlierRefusal, setEarlierRefusal] = useState("");
  const owner = useRef<Feedback | null>(null);
  const copyRequest = useRef(0);
  const supersededNotice = useRef<number | null>(null);

  function show(text: string, source: Feedback | null) {
    if (source && source.kind !== "copy" && source.epoch === supersededNotice.current) return;
    copyRequest.current += 1;
    if (source?.kind !== "copy") setEarlierRefusal("");
    owner.current = source;
    setMessage(text);
  }

  // Copy owns the field, but a failed lookup still needs an explanation.
  function refusePending(text: string, epoch: number) {
    if (epoch === supersededNotice.current) {
      setEarlierRefusal(text);
      return;
    }
    show(text, { kind: "refusal", epoch });
  }

  function edit(text: string) {
    setEarlierRefusal("");
    copyRequest.current += 1;
    setInput(text);
    if (owner.current?.kind === "copy") show("", null);
  }

  function leave(epoch: number) {
    setEarlierRefusal("");
    copyRequest.current += 1;
    const current = owner.current;
    if (
      current &&
      (current.kind === "pending" || current.kind === "destination") &&
      current.epoch === epoch
    ) {
      show("", null);
    }
  }

  // Copy can supersede a pending link's notice while staying on this Project.
  // Retire that copy when the Project or Workspace changes, without editing the field.
  function changeContext() {
    setEarlierRefusal("");
    copyRequest.current += 1;
    supersededNotice.current = null;
    if (owner.current?.kind === "copy") show("", null);
  }

  async function copy(link: AddressableObjectLink) {
    const text = formatObjectLink(link);
    // An earlier Mission may finish loading, but Copy now owns this field.
    // Retire its message only. The link can still select its destination.
    if (owner.current?.kind === "pending") {
      supersededNotice.current = owner.current.epoch;
      show("", null);
    }
    edit(text);
    const request = copyRequest.current;
    let outcome: string;
    try {
      await navigator.clipboard.writeText(text);
      const name = link.kind === "project" ? "Project" : link.kind === "mission" ? "Mission" : "Briefing";
      outcome = `Copied ${name} link.`;
    } catch {
      outcome = "Beacon could not copy the link. You can copy it from the link field.";
    }
    if (request === copyRequest.current) show(outcome, { kind: "copy" });
  }

  return { input, message, earlierRefusal, edit, leave, show, refusePending, copy, changeContext };
}
