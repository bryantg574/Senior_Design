// frontend/src/components/EventDetailModal.jsx
import { useCallback, useEffect, useRef, useState } from "react";
import EventCard from "./EventCard";

const ENTRANCE_DIRECTIONS = ["left", "right", "top", "bottom"];
const RESTING = { x: 0, y: 0 };
const AXIS_LOCK_PX = 10;
const EXIT_MS = 240;

export default function EventDetailModal({
  eventId,
  initialOccurrenceId,
  initialLobbyId,
  originTab = "find",
  screenings,
  loading,
  error,
  lobbiesByOccurrence,
  onLoadLobbies,
  onCreateLobby,
  onToggleLobbyMembership,
  onShare,
  isSignedIn,
  onClose,
}) {
  const [entranceDirection] = useState(
    () => ENTRANCE_DIRECTIONS[Math.floor(Math.random() * ENTRANCE_DIRECTIONS.length)]
  );
  const [selectedOccurrenceId, setSelectedOccurrenceId] = useState(
    () => initialOccurrenceId ?? undefined
  );
  const [groupsOpen, setGroupsOpen] = useState(() => initialLobbyId != null);
  const [offset, setOffset] = useState(RESTING);
  const [dragging, setDragging] = useState(false);
  const [exiting, setExiting] = useState(false);
  const gesture = useRef(null);
  const exitTimer = useRef(null);
  const closeBtnRef = useRef(null);
  const cardRef = useRef(null);

  useEffect(() => () => window.clearTimeout(exitTimer.current), []);

  useEffect(() => {
    closeBtnRef.current?.focus({ preventScroll: true });
  }, []);

  const dismissWithDirection = useCallback(
    (flyX, flyY) => {
      if (exitTimer.current !== null) return;
      setExiting(true);
      setOffset({ x: flyX, y: flyY });

      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      exitTimer.current = window.setTimeout(() => {
        exitTimer.current = null;
        onClose();
      }, reducedMotion ? 0 : EXIT_MS);
    },
    [onClose]
  );

  useEffect(() => {
    function handleKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  function pointerDown(event) {
    if (
      exitTimer.current !== null ||
      gesture.current ||
      event.button !== 0 ||
      event.target.closest("a, button, input, select, textarea, summary, label, [data-no-drag]")
    ) {
      return;
    }

    gesture.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      axis: null,
      pointerType: event.pointerType,
    };

    if (event.pointerType !== "touch") {
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
  }

  function pointerMove(event) {
    const origin = gesture.current;
    if (origin?.id !== event.pointerId) return;

    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;

    if (origin.axis === null && Math.hypot(dx, dy) >= AXIS_LOCK_PX) {
      origin.axis = Math.abs(dx) >= Math.abs(dy) ? "horizontal" : "vertical";
      if (origin.pointerType === "touch") {
        if (origin.axis === "vertical") {
          gesture.current = null;
          setDragging(false);
          setOffset(RESTING);
          return;
        }
        setDragging(true);
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Safe fallback if pointer capture is unavailable
        }
      }
    }

    if (origin.pointerType === "touch") {
      if (origin.axis !== "horizontal") return;
      setOffset({ x: dx, y: dy * 0.15 });
      return;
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

    if (event.type !== "pointerup") {
      setOffset(RESTING);
      return;
    }

    if (origin.pointerType === "touch" && lockedAxis !== "horizontal") {
      setOffset(RESTING);
      return;
    }

    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    const cardWidth = cardRef.current?.clientWidth || window.innerWidth;
    const cardHeight = cardRef.current?.clientHeight || window.innerHeight;
    const horizontalThreshold = Math.min(140, Math.max(70, cardWidth * 0.16));
    const verticalThreshold = Math.min(120, Math.max(65, cardHeight * 0.13));

    if (lockedAxis === "horizontal" && Math.abs(dx) >= horizontalThreshold) {
      dismissWithDirection(window.innerWidth * (dx > 0 ? 1.2 : -1.2), dy * 0.15);
    } else if (
      origin.pointerType !== "touch" &&
      lockedAxis === "vertical" &&
      Math.abs(dy) >= verticalThreshold
    ) {
      dismissWithDirection(dx * 0.15, window.innerHeight * (dy > 0 ? 1.1 : -1.1));
    } else {
      setOffset(RESTING);
    }
  }

  const isCardActive = dragging || exiting;
  const rotation = Math.max(-14, Math.min(14, offset.x / 30));
  const titleText = screenings?.[0]?.title || `Event ${eventId}`;

  return (
    <div
      className="detail-overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      data-entrance={entranceDirection}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`detail-overlay-entrance enter-from-${entranceDirection}`}>
        <div
          ref={cardRef}
          className={`detail-overlay-card ${dragging ? "is-dragging" : ""} ${
            isCardActive ? "is-card-active" : ""
          } ${exiting ? "is-exiting" : ""}`}
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) rotate(${rotation}deg)`,
            opacity: exiting ? 0 : 1,
          }}
          onPointerDown={pointerDown}
          onPointerMove={pointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
        >
          <button
            ref={closeBtnRef}
            type="button"
            className="detail-close-btn"
            aria-label="Close event details"
            data-no-drag="true"
            onClick={onClose}
          >
            &times;
          </button>

          <div className={`card-scroll-area ${groupsOpen ? "groups-open" : ""}`}>
            {loading ? (
              <section className="event-card-page">
                <p className="status-msg" role="status">Loading event...</p>
              </section>
            ) : error || !screenings?.length ? (
              <section className="event-card-page">
                <div className="glass-panel centered-panel">
                  <h2>Event unavailable</h2>
                  <p className="panel-subtitle error-text">
                    {error || "This event could not be found."}
                  </p>
                  <div className="panel-actions">
                    <button type="button" className="pill-cta" onClick={onClose}>
                      {originTab === "profile" ? "Back to Profile" : "Back to Find"}
                    </button>
                  </div>
                </div>
              </section>
            ) : (
              <EventCard
                event={screenings[0]}
                screenings={screenings}
                variant="detail"
                selectedOccurrenceId={selectedOccurrenceId}
                onSelectOccurrenceId={setSelectedOccurrenceId}
                groupsOpen={groupsOpen}
                lobbyProgress={groupsOpen ? 1 : 0}
                onToggleGroups={setGroupsOpen}
                lobbiesByOccurrence={lobbiesByOccurrence}
                onLoadLobbies={onLoadLobbies}
                onCreateLobby={onCreateLobby}
                onToggleLobbyMembership={onToggleLobbyMembership}
                focusLobbyId={initialLobbyId}
                onShare={onShare}
                isSignedIn={isSignedIn}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
