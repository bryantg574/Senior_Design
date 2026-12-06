// frontend/src/components/EventDeck.jsx
import { useCallback, useEffect, useRef, useState } from "react";
import EventCard from "./EventCard";
import { formatShowtime, screeningKey, shareOrCopyEvent, webUrl } from "../utils/eventFormat";
import { feedbackCardKey } from "../utils/pickStages";

const RESTING = { x: 0, y: 0 };
const AXIS_LOCK_PX = 10;
const ANIMATION_MS = 260;
const IDLE_HINT_DELAY_MS = 3000;

const LEFT_ACTION = "not_interested";
const RIGHT_ACTION = "interested";

function horizontalAction(dx) {
  return dx < 0 ? LEFT_ACTION : RIGHT_ACTION;
}

function resolveIntentForAxis(axis, dx, dy, horizontalThreshold, verticalThreshold) {
  if (axis === "horizontal" && Math.abs(dx) >= horizontalThreshold) {
    return horizontalAction(dx);
  }
  if (axis === "vertical" && Math.abs(dy) >= verticalThreshold) {
    return dy < 0 ? "share" : "groups";
  }
  return null;
}

function HintChevronIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="3.25"
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
    >
      <path d="M8.5 4.5L16.5 12L8.5 19.5" />
    </svg>
  );
}

export default function EventDeck({
  entries,
  feedback,
  serverSavedKeys,
  savedCount,
  lobbiesByOccurrence,
  onLoadLobbies,
  onCreateLobby,
  onToggleLobbyMembership,
  isSignedIn,
  loadingMore,
  loadMoreError,
  onRetryLoadMore,
  onUpdateFeedback,
  onSaveEvent,
  onUnsaveEvent,
  onSavedChanged,
  onSaveMovie,
  onUnsaveMovie,
  onRecordShare,
  onUnshareEvent,
  onRecordMovieShare,
  onUnshareMovie,
  onOpenSaved,
  onResetDeck,
}) {
  const [offset, setOffset] = useState(RESTING);
  const [dragAxis, setDragAxis] = useState(null); // null | "horizontal" | "vertical"
  const [leaving, setLeaving] = useState(null);
  const [leavingAction, setLeavingAction] = useState(null);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareSaving, setShareSaving] = useState(false);
  const [shareHistoryError, setShareHistoryError] = useState(false);
  const [shareResult, setShareResult] = useState(null); // null | "suggested" | "copied" | "failed" | "canceled"
  const [shareMeta, setShareMeta] = useState(null); // { occurrenceId, url, shareId }
  const [selectedOccurrenceByEvent, setSelectedOccurrenceByEvent] = useState({});
  const [shareNote, setShareNote] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [showHints, setShowHints] = useState(false);
  const gesture = useRef(null);
  const animation = useRef(null);
  const deckCardRef = useRef(null);
  const saveInFlightRef = useRef(false);
  const undoInFlightRef = useRef(false);
  const shareInFlightRef = useRef(false);

  useEffect(() => () => window.clearTimeout(animation.current), []);

  const voted = new Set(feedback.map((item) => feedbackCardKey(item)));
  const savedKeys = new Set([
    ...feedback
      .filter((item) => item.action === "interested" || item.action === "plan_to_go")
      .map((item) => feedbackCardKey(item)),
    ...(serverSavedKeys || []),
  ]);
  const effectiveSavedCount = typeof savedCount === "number" ? savedCount : savedKeys.size;

  const remaining = entries.filter(([cardKey]) => !voted.has(cardKey) && !serverSavedKeys?.has(cardKey));
  const active = leaving || remaining[0] || null;
  const behindPool = active ? remaining.filter(([cardKey]) => cardKey !== active[0]) : [];
  const next = behindPool[0] || null;
  const preloadEntry = behindPool[1] || null;
  const last = feedback.at(-1);

  const activeEventId = active?.[0];
  const activeIsMovie = active?.[1]?.[0]?.kind === "movie";
  const hintsBlocked = dragging || saving || groupsOpen || shareOpen || Boolean(leaving);

  useEffect(() => {
    if (activeEventId == null || hintsBlocked) return undefined;

    let timer;

    function restartTimer() {
      window.clearTimeout(timer);
      setShowHints(false);
      timer = window.setTimeout(() => setShowHints(true), IDLE_HINT_DELAY_MS);
    }

    const activityEvents = ["pointermove", "pointerdown", "keydown", "wheel"];
    for (const name of activityEvents) {
      window.addEventListener(name, restartTimer, { passive: true });
    }
    timer = window.setTimeout(() => setShowHints(true), IDLE_HINT_DELAY_MS);

    return () => {
      window.clearTimeout(timer);
      for (const name of activityEvents) {
        window.removeEventListener(name, restartTimer);
      }
    };
  }, [activeEventId, hintsBlocked]);

  const hintsVisible = showHints && activeEventId != null && !hintsBlocked;

  //Preload the card behind `next` so rapid consecutive swipes never wait on images.
  useEffect(() => {
    const url = webUrl(preloadEntry?.[1]?.[0]?.image_url);
    if (!url) return;
    const img = new Image();
    img.src = url;
  }, [preloadEntry]);

  const advanceDeckWithAction = useCallback(
    (entryToAdvance, action, flyOffset, sharedInfo = null) => {
      if (!entryToAdvance || animation.current !== null) return;

      const [cardKey, screenings] = entryToAdvance;
      const primary = screenings[0];
      const isMovie = primary?.kind === "movie";
      const numericEventId = !isMovie ? (primary?.event_id ?? primary?.id ?? null) : null;

      setShareOpen(false);
      setGroupsOpen(false);
      setShowHints(false);
      setDragAxis(null);
      setLeaving(entryToAdvance);
      setLeavingAction(action);
      setOffset(flyOffset);

      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      animation.current = window.setTimeout(() => {
        animation.current = null;
        onUpdateFeedback((prev) => [
          ...prev,
          {
            card_key: cardKey,
            card_kind: isMovie ? "movie" : "event",
            event_id: numericEventId,
            tmdb_id: isMovie ? primary?.tmdb_id : null,
            action,
            rank: entries.indexOf(entryToAdvance) + 1,
            event_title: primary?.title || "Untitled event",
            event: primary,
            screenings: isMovie ? [] : screenings,
            shared_occurrence_id: sharedInfo?.occurrenceId ?? null,
            shared_url: sharedInfo?.url ?? null,
            share_id: sharedInfo?.shareId ?? null,
            occurred_at: new Date().toISOString(),
          },
        ]);
        if (!isMovie && action === "interested") {
          onSavedChanged?.();
        }
        setLeaving(null);
        setLeavingAction(null);
        setShareResult(null);
        setShareMeta(null);
        setShareHistoryError(false);
        setCopyStatus("");
        setShareNote("");
        setOffset(RESTING);
      }, reducedMotion ? 0 : ANIMATION_MS);
    },
    [entries, onSavedChanged, onUpdateFeedback]
  );

  const openShareSheet = useCallback(() => {
    setSaveError("");
    setShareResult(null);
    setShareMeta(null);
    setShareHistoryError(false);
    setCopyStatus("");
    setShareOpen(true);
    setShowHints(false);
    setDragAxis(null);
    setOffset(RESTING);
  }, []);

  const closeShareSheet = useCallback(() => {
    if (shareInFlightRef.current) return;
    if (shareResult === "suggested" || shareResult === "copied") {
      advanceDeckWithAction(
        active,
        shareResult,
        {
          x: 0,
          y: -window.innerHeight * 1.1,
        },
        shareMeta
      );
      return;
    }
    setShareOpen(false);
    setShareResult(null);
    setShareMeta(null);
    setShareHistoryError(false);
    setCopyStatus("");
  }, [active, advanceDeckWithAction, shareMeta, shareResult]);

  const openGroupsPanel = useCallback(() => {
    if (activeIsMovie) return;
    setSaveError("");
    setGroupsOpen(true);
    setShowHints(false);
    setDragAxis(null);
    setOffset(RESTING);
  }, [activeIsMovie]);

  const choose = useCallback(
    async (action) => {
      if (
        !active ||
        animation.current !== null ||
        saveInFlightRef.current ||
        undoInFlightRef.current
      ) {
        return;
      }

      const capturedEntry = active;
      const primary = capturedEntry[1]?.[0];
      const isMovie = primary?.kind === "movie";
      const eventId = primary?.event_id ?? primary?.id;
      const flyX = window.innerWidth * (action === LEFT_ACTION ? -1.25 : 1.25);
      const flyY = offset.y * 0.15;

      setSaveError("");

      if (action === "interested") {
        if (isMovie) {
          onSaveMovie?.(primary);
        } else if (onSaveEvent && eventId != null) {
          saveInFlightRef.current = true;
          setSaving(true);
          try {
            await onSaveEvent(eventId);
          } catch {
            setDragAxis(null);
            setOffset(RESTING);
            setSaveError("Couldn’t save this event. Try again.");
            return;
          } finally {
            saveInFlightRef.current = false;
            setSaving(false);
          }
        }
      }

      advanceDeckWithAction(capturedEntry, action, { x: flyX, y: flyY });
    },
    [active, advanceDeckWithAction, offset.y, onSaveEvent, onSaveMovie]
  );

  const handleUndo = useCallback(async () => {
    if (!last || leaving || saveInFlightRef.current || undoInFlightRef.current) return;
    setSaveError("");

    const isMovieRecord = last.card_kind === "movie" || (last.tmdb_id != null && last.event_id == null);
    const isSaveAction = last.action === "interested" || last.action === "plan_to_go";
    const isShareAction = last.action === "suggested" || last.action === "copied";

    if (isMovieRecord) {
      if (isSaveAction) {
        onUnsaveMovie?.(last.tmdb_id);
      } else if (isShareAction) {
        onUnshareMovie?.(last.tmdb_id, last.occurred_at);
      }
    } else if (isSaveAction && onUnsaveEvent && last.event_id != null) {
      undoInFlightRef.current = true;
      setUndoing(true);
      try {
        await onUnsaveEvent(last.event_id);
      } catch {
        setSaveError("Couldn’t undo save. Try again.");
        return;
      } finally {
        undoInFlightRef.current = false;
        setUndoing(false);
      }
    } else if (isShareAction && last.share_id != null && onUnshareEvent) {
      undoInFlightRef.current = true;
      setUndoing(true);
      try {
        await onUnshareEvent(last.share_id);
      } catch {
        setSaveError("Couldn’t undo share. Try again.");
        return;
      } finally {
        undoInFlightRef.current = false;
        setUndoing(false);
      }
    }

    onUpdateFeedback((prev) => {
      const lastItem = prev.at(-1);
      if (!lastItem) return prev;
      if (
        feedbackCardKey(lastItem) === feedbackCardKey(last) &&
        lastItem.action === last.action &&
        lastItem.occurred_at === last.occurred_at
      ) {
        return prev.slice(0, -1);
      }
      return prev;
    });
  }, [last, leaving, onUnshareEvent, onUnshareMovie, onUnsaveEvent, onUnsaveMovie, onUpdateFeedback]);

  useEffect(() => {
    function handleKeyDown(event) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "Escape") {
        if (shareOpen) {
          event.preventDefault();
          closeShareSheet();
          return;
        }
        if (groupsOpen) {
          event.preventDefault();
          setGroupsOpen(false);
          return;
        }
      }

      const target = event.target;
      const focusedInsideIgnored =
        target?.closest?.("[data-showtime-control], [data-no-drag], input, textarea, select") ||
        document.activeElement?.closest?.("[data-showtime-control]");
      if (focusedInsideIgnored) return;
      if (shareOpen || !active || saveInFlightRef.current || undoInFlightRef.current) return;

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        choose(LEFT_ACTION);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        choose(RIGHT_ACTION);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        openShareSheet();
      } else if (event.key === "ArrowDown") {
        if (!activeIsMovie) {
          event.preventDefault();
          openGroupsPanel();
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [active, activeIsMovie, choose, closeShareSheet, groupsOpen, openGroupsPanel, openShareSheet, shareOpen]);

  function pointerDown(event) {
    if (
      shareOpen ||
      animation.current !== null ||
      saveInFlightRef.current ||
      undoInFlightRef.current ||
      gesture.current ||
      event.button !== 0 ||
      event.target.closest("a, button, input, select, textarea, summary, label, [data-no-drag]")
    ) {
      return;
    }

    setSaveError("");
    gesture.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      axis: null,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    setShowHints(false);
    setDragAxis(null);
  }

  function pointerMove(event) {
    const origin = gesture.current;
    if (origin?.id !== event.pointerId) return;

    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;

    if (origin.axis === null && Math.hypot(dx, dy) >= AXIS_LOCK_PX) {
      origin.axis = Math.abs(dx) >= Math.abs(dy) ? "horizontal" : "vertical";
      setDragAxis(origin.axis);
    }

    setOffset({ x: dx, y: dy });
  }

  function finishDrag(event) {
    const origin = gesture.current;
    if (origin?.id !== event.pointerId) return;

    const lockedAxis =
      origin.axis ||
      (Math.abs(event.clientX - origin.x) >= Math.abs(event.clientY - origin.y)
        ? "horizontal"
        : "vertical");

    gesture.current = null;
    setDragging(false);

    const horizontalThreshold = Math.min(140, Math.max(70, event.currentTarget.clientWidth * 0.16));
    const verticalThreshold = Math.min(120, Math.max(65, event.currentTarget.clientHeight * 0.13));
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;

    const intent =
      event.type === "pointerup"
        ? resolveIntentForAxis(lockedAxis, dx, dy, horizontalThreshold, verticalThreshold)
        : null;

    if (intent === "interested" || intent === "not_interested") {
      choose(intent);
    } else if (intent === "share") {
      if (groupsOpen) {
        setGroupsOpen(false);
        setDragAxis(null);
        setOffset(RESTING);
      } else {
        openShareSheet();
      }
    } else if (intent === "groups") {
      if (!activeIsMovie) {
        openGroupsPanel();
      } else {
        setDragAxis(null);
        setOffset(RESTING);
      }
    } else {
      setDragAxis(null);
      setOffset(RESTING);
    }
  }

  if (!active) {
    return (
      <section className="deck-empty-page" aria-label="No more events">
        <div className="glass-panel centered-panel">
          <h2>You&apos;ve seen every loaded event</h2>
          <p className="panel-subtitle">
            {loadMoreError
              ? `Could not load more events: ${loadMoreError}`
              : loadingMore
                ? "Loading the next batch of events..."
                : effectiveSavedCount > 0
                  ? `You saved ${effectiveSavedCount} ${effectiveSavedCount === 1 ? "event" : "events"}.`
                  : "Reset your deck or change your filters in Find to discover more."}
          </p>
          <div className="panel-actions">
            {loadMoreError && (
              <button
                type="button"
                className="pill-cta"
                disabled={loadingMore}
                onClick={onRetryLoadMore}
              >
                Retry
              </button>
            )}
            {effectiveSavedCount > 0 && (
              <button
                type="button"
                className={`pill-cta ${loadMoreError ? "secondary" : ""}`}
                onClick={onOpenSaved}
              >
                View Saved ({effectiveSavedCount})
              </button>
            )}
            <button type="button" className="pill-cta secondary" onClick={onResetDeck}>
              Start deck over
            </button>
          </div>
        </div>
      </section>
    );
  }

  const [activeId, activeScreenings] = active;
  const activeEvent = activeScreenings[0];
  const activeCardIsMovie = activeEvent?.kind === "movie";
  const activeNumericEventId = !activeCardIsMovie
    ? (activeEvent?.event_id ?? activeEvent?.id ?? null)
    : null;
  const storedOccurrenceId = selectedOccurrenceByEvent[activeId];
  const matchedIdx = storedOccurrenceId
    ? activeScreenings.findIndex((s, i) => screeningKey(s, i) === String(storedOccurrenceId))
    : 0;
  const safeIdx = matchedIdx >= 0 ? matchedIdx : 0;
  const selectedScreening = activeScreenings[safeIdx] || activeEvent;
  const selectedOccurrenceId = activeCardIsMovie
    ? null
    : screeningKey(selectedScreening, safeIdx);

  const selectedWhen = formatShowtime(selectedScreening);
  const selectedVenue =
    selectedScreening.venue_name || selectedScreening.location_name || "Venue TBA";
  const selectedShareUrl = activeCardIsMovie
    ? webUrl(activeEvent.tmdb_url) || window.location.href
    : webUrl(selectedScreening.ticket_url) ||
      webUrl(selectedScreening.source_url || selectedScreening.url) ||
      window.location.href;

  function setActiveOccurrenceId(nextOccurrenceId) {
    setSelectedOccurrenceByEvent((prev) => ({
      ...prev,
      [activeId]: nextOccurrenceId,
    }));
  }

  function buildShareMessage() {
    const notePrefix = shareNote.trim() ? `${shareNote.trim()} — ` : "";
    if (activeCardIsMovie) {
      return `${notePrefix}${activeEvent.title} (${activeEvent.movie_badge || "Movie pick"})`;
    }
    return `${notePrefix}${activeEvent.title} (${selectedWhen} at ${selectedVenue})`;
  }

  function numericOccurrenceId(screening) {
    const raw = screening?.occurrence_id;
    if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }

  async function persistCapturedShare(capturedEventId, occurrenceIdInt, action, url) {
    if (!onRecordShare || capturedEventId == null) return null;
    shareInFlightRef.current = true;
    setShareSaving(true);
    try {
      const created = await onRecordShare({
        event_id: capturedEventId,
        occurrence_id: occurrenceIdInt,
        action,
        shared_url: url,
      });
      return created?.id ?? null;
    } finally {
      shareInFlightRef.current = false;
      setShareSaving(false);
    }
  }

  async function handleSuggestToFriends() {
    if (shareInFlightRef.current) return;

    const text = buildShareMessage();
    const capturedEvent = activeEvent;
    const capturedIsMovie = activeCardIsMovie;
    const capturedEventId = activeNumericEventId;
    const capturedOccurrenceIdInt = capturedIsMovie ? null : numericOccurrenceId(selectedScreening);
    const capturedMeta = {
      occurrenceId: selectedOccurrenceId,
      url: selectedShareUrl,
      shareId: null,
    };

    if (navigator.share) {
      let resultAction;
      try {
        resultAction = await shareOrCopyEvent({
          title: capturedEvent.title,
          text,
          url: selectedShareUrl,
        });
      } catch {
        setShareResult("failed");
        setCopyStatus("Could not share right now.");
        return;
      }

      if (resultAction === null) {
        setShareResult("canceled");
        setCopyStatus("Share canceled. Try again anytime.");
        return;
      }

      setShareHistoryError(false);
      if (capturedIsMovie) {
        onRecordMovieShare?.(capturedEvent, "suggested", capturedMeta.url);
        setShareResult("suggested");
        setShareMeta(capturedMeta);
        setCopyStatus("Suggested to friends!");
        return;
      }

      try {
        capturedMeta.shareId = await persistCapturedShare(
          capturedEventId,
          capturedOccurrenceIdInt,
          "suggested",
          capturedMeta.url
        );
        setShareResult("suggested");
        setShareMeta(capturedMeta);
        setCopyStatus("Suggested to friends!");
      } catch {
        setShareHistoryError(true);
        setShareResult("suggested");
        setShareMeta(capturedMeta);
        setCopyStatus("Suggested to friends, but history couldn’t be saved.");
      }
      return;
    }

    // Fallback when web share API is unavailable copy to clipboard and record as copied.
    await handleCopyLink();
  }

  async function handleCopyLink() {
    if (shareInFlightRef.current) return;

    const fullText = `${buildShareMessage()} ${selectedShareUrl}`;
    const capturedEvent = activeEvent;
    const capturedIsMovie = activeCardIsMovie;
    const capturedEventId = activeNumericEventId;
    const capturedOccurrenceIdInt = capturedIsMovie ? null : numericOccurrenceId(selectedScreening);
    const capturedMeta = {
      occurrenceId: selectedOccurrenceId,
      url: selectedShareUrl,
      shareId: null,
    };

    try {
      await navigator.clipboard.writeText(fullText);
    } catch {
      setShareResult("failed");
      setShareHistoryError(false);
      setCopyStatus("Copy unavailable in this browser.");
      return;
    }

    setShareHistoryError(false);
    if (capturedIsMovie) {
      onRecordMovieShare?.(capturedEvent, "copied", capturedMeta.url);
      setShareResult("copied");
      setShareMeta(capturedMeta);
      setCopyStatus("Link copied to clipboard!");
      return;
    }

    try {
      capturedMeta.shareId = await persistCapturedShare(
        capturedEventId,
        capturedOccurrenceIdInt,
        "copied",
        capturedMeta.url
      );
      setShareResult("copied");
      setShareMeta(capturedMeta);
      setCopyStatus("Link copied to clipboard!");
    } catch {
      setShareHistoryError(true);
      setShareResult("copied");
      setShareMeta(capturedMeta);
      setCopyStatus("Link copied, but history couldn’t be saved.");
    }
  }

  const visibleCards = [];
  if (next) visibleCards.push({ entry: next, isTop: false });
  visibleCards.push({ entry: active, isTop: true });

  const cardWidth = deckCardRef.current?.clientWidth || 1280;
  const cardHeight = deckCardRef.current?.clientHeight || 860;
  const horizontalThreshold = Math.min(140, Math.max(70, cardWidth * 0.16));
  const verticalThreshold = Math.min(120, Math.max(65, cardHeight * 0.13));

  const isHorizontalExit =
    leavingAction === "interested" || leavingAction === "not_interested";
  const isShareExit = leavingAction === "suggested" || leavingAction === "copied";
  const isHorizontalDrag = dragging && dragAxis === "horizontal";
  const isVerticalDrag = dragging && dragAxis === "vertical";
  const isPullingDownToReveal = isVerticalDrag && offset.y > 0 && !groupsOpen && !activeCardIsMovie;
  const isPullingUp = isVerticalDrag && offset.y < 0;

  //Full card response overlay crossfade (left/right/up drag, open share sheet, or locked during exit).
  let overlayDirection = null;
  let overlayOpacity = 0;
  if (isHorizontalExit) {
    overlayDirection = leavingAction;
    overlayOpacity = 1;
  } else if (saving) {
    overlayDirection = RIGHT_ACTION;
    overlayOpacity = 1;
  } else if (isShareExit || shareOpen) {
    overlayDirection = "share";
    overlayOpacity = 1;
  } else if (isHorizontalDrag && offset.x !== 0) {
    overlayDirection = horizontalAction(offset.x);
    overlayOpacity = Math.min(
      1,
      Math.max(0, (Math.abs(offset.x) - AXIS_LOCK_PX) / Math.max(1, horizontalThreshold - AXIS_LOCK_PX))
    );
  } else if (isPullingUp && !groupsOpen && offset.y < 0) {
    overlayDirection = "share";
    overlayOpacity = Math.min(
      1,
      Math.max(0, (Math.abs(offset.y) - AXIS_LOCK_PX) / Math.max(1, verticalThreshold - AXIS_LOCK_PX))
    );
  }
  const contentOpacity =
    isHorizontalExit || saving || isShareExit || shareOpen || isHorizontalDrag || (isPullingUp && !groupsOpen)
      ? 1 - overlayOpacity
      : 1;

  // Card translation and rotation respects locked gesture direction and bottom anchored lobby pull down.
  let translateX = 0;
  let translateY = 0;
  let rotation = 0;
  if (isShareExit) {
    translateY = offset.y;
  } else if (isHorizontalExit || isHorizontalDrag || (saving && offset.x > 0)) {
    translateX = offset.x;
    translateY = offset.y * 0.15;
    rotation = Math.max(-16, Math.min(16, offset.x / 28));
  } else if (isPullingUp) {
    translateY = offset.y * 0.45;
  }

  const isCardActive =
    Boolean(leaving) || isHorizontalDrag || isPullingUp;
  const lobbyProgress = groupsOpen
    ? 1
    : isPullingDownToReveal
      ? Math.min(1, Math.max(0, offset.y / verticalThreshold))
      : 0;

  const lastActionLabel =
    last?.action === "interested" || last?.action === "plan_to_go"
      ? "Saved"
      : last?.action === "suggested"
        ? "Suggested"
        : last?.action === "copied"
          ? "Copied link"
          : "Passed";

  return (
    <section className="fullpage-deck" aria-label="Event discovery cards">
      {visibleCards.map(({ entry, isTop }) => {
        const [eventId, screenings] = entry;
        const primaryEvent = screenings[0];
        const cardOccurrenceId = selectedOccurrenceByEvent[eventId];

        const cardStyle = isTop
          ? {
              transform: `translate3d(${translateX}px, ${translateY}px, 0) rotate(${rotation}deg)`,
              opacity: isShareExit ? 0 : 1,
            }
          : undefined;

        const stateClass = isTop
          ? `is-top ${dragging ? "is-dragging" : ""} ${
              isCardActive ? "is-card-active" : ""
            } ${isShareExit ? "is-share-exiting" : ""} ${groupsOpen ? "is-groups-open" : ""}`
          : "is-behind";

        return (
          <div
            key={eventId}
            ref={isTop ? deckCardRef : undefined}
            data-card-key={String(eventId)}
            data-card-kind={primaryEvent?.kind === "movie" ? "movie" : "event"}
            className={`fullpage-card ${stateClass}`}
            style={cardStyle}
            aria-hidden={!isTop}
            onPointerDown={isTop ? pointerDown : undefined}
            onPointerMove={isTop ? pointerMove : undefined}
            onPointerUp={isTop ? finishDrag : undefined}
            onPointerCancel={isTop ? finishDrag : undefined}
            onLostPointerCapture={isTop ? finishDrag : undefined}
          >
            {isTop && (
              <>
                <div
                  className={`fullpage-swipe-overlay interested ${
                    dragging ? "no-transition" : ""
                  }`}
                  style={{
                    opacity: overlayDirection === "interested" ? overlayOpacity : 0,
                  }}
                  aria-hidden="true"
                >
                  <span className="fullpage-overlay-label">I&apos;ll think about it</span>
                </div>

                <div
                  className={`fullpage-swipe-overlay not_interested ${
                    dragging ? "no-transition" : ""
                  }`}
                  style={{
                    opacity: overlayDirection === "not_interested" ? overlayOpacity : 0,
                  }}
                  aria-hidden="true"
                >
                  <span className="fullpage-overlay-label">Nope</span>
                </div>

                <div
                  className={`fullpage-swipe-overlay share ${
                    dragging || isShareExit ? "no-transition" : ""
                  }`}
                  style={{
                    opacity: overlayDirection === "share" ? overlayOpacity : 0,
                  }}
                  aria-hidden="true"
                >
                  <span className="fullpage-overlay-label">Suggest to Friends</span>
                </div>
              </>
            )}

            <div
              className={`deck-card-content-fade ${
                dragging || isShareExit ? "no-transition" : ""
              }`}
              style={isTop ? { opacity: contentOpacity } : undefined}
            >
              <div className={`card-scroll-area ${isTop && groupsOpen ? "groups-open" : ""}`}>
                <EventCard
                  event={primaryEvent}
                  screenings={screenings}
                  variant="deck"
                  selectedOccurrenceId={cardOccurrenceId}
                  onSelectOccurrenceId={
                    isTop
                      ? (nextId) =>
                          setSelectedOccurrenceByEvent((prev) => ({
                            ...prev,
                            [eventId]: nextId,
                          }))
                      : undefined
                  }
                  groupsOpen={isTop ? groupsOpen : false}
                  lobbyProgress={isTop ? lobbyProgress : 0}
                  isLobbyDragging={isTop && isPullingDownToReveal}
                  onToggleGroups={isTop ? setGroupsOpen : undefined}
                  lobbiesByOccurrence={lobbiesByOccurrence}
                  onLoadLobbies={onLoadLobbies}
                  onCreateLobby={onCreateLobby}
                  onToggleLobbyMembership={onToggleLobbyMembership}
                  onShare={isTop ? openShareSheet : undefined}
                  isSignedIn={isSignedIn}
                />
              </div>
            </div>
          </div>
        );
      })}

      {/* Four translucent idle directional hints anchored to the viewport */}
      <div
        className={`deck-hints-layer ${hintsVisible ? "is-visible" : ""}`}
        aria-hidden="true"
      >
        <div className="deck-hint-edge top">
          <span className="deck-hint-arrow">
            <HintChevronIcon />
          </span>
          <span className="deck-hint-label">Share</span>
        </div>
        <div className="deck-hint-edge left">
          <span className="deck-hint-arrow">
            <HintChevronIcon />
          </span>
          <span className="deck-hint-label">Nope</span>
        </div>
        <div className="deck-hint-edge right">
          <span className="deck-hint-label">I&apos;ll think about it</span>
          <span className="deck-hint-arrow">
            <HintChevronIcon />
          </span>
        </div>
        {!activeCardIsMovie && (
          <div className="deck-hint-edge bottom">
            <span className="deck-hint-label">Groups</span>
            <span className="deck-hint-arrow">
              <HintChevronIcon />
            </span>
          </div>
        )}
      </div>

      {/* Bottom Floating Undo & Background Load Status*/}
      {!groupsOpen && (last || loadMoreError || loadingMore || saveError) && (
        <div className="deck-bottom-bar">
          {saveError && (
            <div className="deck-status-pill warning" role="alert">
              <span>{saveError}</span>
            </div>
          )}

          {loadMoreError && (
            <div className="deck-status-pill warning" role="alert">
              <span>Could not load more events.</span>
              <button
                type="button"
                className="undo-pill-btn"
                disabled={loadingMore}
                onClick={onRetryLoadMore}
              >
                Retry
              </button>
            </div>
          )}

          {last && (
            <div className="deck-status-pill" role="status">
              <span>
                {lastActionLabel}: <strong>{last.event_title}</strong>
              </span>
              <button
                type="button"
                className="undo-pill-btn"
                disabled={Boolean(leaving) || undoing || saving}
                onClick={handleUndo}
              >
                Undo
              </button>
            </div>
          )}
        </div>
      )}

      {/* Swipe Up: Suggest to Friends / Share Sheet */}
      {shareOpen && (
        <div
          className="sheet-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={`Suggest ${activeEvent.title} to friends`}
          onClick={closeShareSheet}
        >
          <div className="glass-panel share-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="share-sheet-header">
              <div>
                <p className="paper-kicker light">Suggest to friends</p>
                <h3>{activeEvent.title}</h3>
              </div>
              <button
                type="button"
                className="paper-close-btn light"
                onClick={closeShareSheet}
                aria-label="Close share sheet"
              >
                &times;
              </button>
            </div>

            {!activeCardIsMovie && activeScreenings.length > 1 && (
              <div className="share-showtime-picker">
                <span className="section-label">Which showtime?</span>
                <div className="share-showtime-pills">
                  {activeScreenings.map((screening, idx) => {
                    const sId = screeningKey(screening, idx);
                    return (
                      <button
                        key={sId}
                        type="button"
                        className={`filter-btn ${safeIdx === idx ? "active" : ""}`}
                        onClick={() => setActiveOccurrenceId(sId)}
                      >
                        {formatShowtime(screening)} &middot;{" "}
                        {screening.venue_name || screening.location_name || "Venue TBA"}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <p className="share-preview-box">{buildShareMessage()}</p>

            <label className="share-note-label">
              Add a note for friends (optional)
              <input
                type="text"
                value={shareNote}
                onChange={(e) => setShareNote(e.target.value)}
                placeholder="Anyone down for this?"
                maxLength={120}
              />
            </label>

            <div className="panel-actions">
              <button
                type="button"
                className="pill-cta"
                disabled={shareSaving}
                onClick={handleSuggestToFriends}
              >
                Suggest to friends
              </button>
              <button
                type="button"
                className="pill-cta secondary"
                disabled={shareSaving}
                onClick={handleCopyLink}
              >
                Copy link
              </button>
            </div>

            {copyStatus && (
              <p
                className={`share-status ${
                  shareResult === "failed" || shareResult === "canceled" || shareHistoryError
                    ? "warning"
                    : ""
                }`}
                role="status"
              >
                {copyStatus}
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
