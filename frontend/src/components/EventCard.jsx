// frontend/src/components/EventCard.jsx
import { useEffect, useRef, useState } from "react";
import {
  formatPrice,
  formatShowtime,
  screeningKey,
  webUrl,
} from "../utils/eventFormat";

function getCardDescription(description, variant) {
  const text = description?.trim() || "";

  if (variant === "deck" || variant === "detail") return text;

  const limit = 200;
  if (text.length <= limit) return text;

  const preview = text.slice(0, limit);
  const lastSpace = preview.lastIndexOf(" ");
  return `${lastSpace > 0 ? preview.slice(0, lastSpace) : preview}…`;
}

export default function EventCard({
  event,
  screenings = [event],
  variant = "deck",
  selectedOccurrenceId,
  onSelectOccurrenceId,
  groupsOpen,
  lobbyProgress,
  isLobbyDragging = false,
  onToggleGroups,
  lobbiesByOccurrence = {},
  onLoadLobbies,
  onCreateLobby,
  onToggleLobbyMembership,
  focusLobbyId = null,
  isSignedIn = false,
  onShare,
  onOpenEvent,
  onCardNode,
}) {
  const [failedUrl, setFailedUrl] = useState(null);
  const [internalOccurrenceId, setInternalOccurrenceId] = useState(null);
  const [internalGroupsOpen, setInternalGroupsOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [creatingLobby, setCreatingLobby] = useState(false);
  const [pendingLobbyId, setPendingLobbyId] = useState(null);
  const [lobbyActionError, setLobbyActionError] = useState("");
  const [shareFeedback, setShareFeedback] = useState(null);
  const prevBtnRef = useRef(null);
  const nextBtnRef = useRef(null);
  const focusedLobbyRef = useRef(null);
  const scrolledLobbyKeyRef = useRef(null);

  const activeOccurrenceId =
    selectedOccurrenceId !== undefined ? selectedOccurrenceId : internalOccurrenceId;
  const matchedIndex = activeOccurrenceId
    ? screenings.findIndex((s, i) => screeningKey(s, i) === String(activeOccurrenceId))
    : 0;
  const resolvedIndex = matchedIndex >= 0 ? matchedIndex : 0;
  const selected = screenings[resolvedIndex] || event;
  const eventId = event.event_id ?? event.id;

  const isGroupsOpen = groupsOpen !== undefined ? groupsOpen : internalGroupsOpen;
  const effectiveProgress =
    lobbyProgress !== undefined ? lobbyProgress : isGroupsOpen ? 1 : 0;

  function setGroupsVisibility(nextValue) {
    setLobbyActionError("");

    if (onToggleGroups) {
      onToggleGroups(nextValue);
    } else {
      setInternalGroupsOpen(nextValue);
    }
  }

  function selectAtIndex(index) {
    const target = screenings[index];
    if (!target) return;
    const nextId = screeningKey(target, index);
    setLobbyActionError("");
    setShareFeedback(null);

    // Preserve focus inside the showtime selector when an edge button becomes disabled.
    if (document.activeElement === nextBtnRef.current && index >= screenings.length - 1) {
      prevBtnRef.current?.focus();
    } else if (document.activeElement === prevBtnRef.current && index <= 0) {
      nextBtnRef.current?.focus();
    }

    if (onSelectOccurrenceId) {
      onSelectOccurrenceId(nextId);
    } else {
      setInternalOccurrenceId(nextId);
    }
  }

  function handleSelectorKeyDown(e) {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      if (resolvedIndex > 0) selectAtIndex(resolvedIndex - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      if (resolvedIndex < screenings.length - 1) selectAtIndex(resolvedIndex + 1);
    }
  }

  const imageUrl = webUrl(event.image_url);
  const hasImage = Boolean(imageUrl && failedUrl !== imageUrl);

  const isMovieCard = event?.kind === "movie";
  const categoryLabel = event.category || event.categories?.[0] || "Event";
  const releaseYear =
    typeof event.release_date === "string" && event.release_date.length >= 4
      ? event.release_date.slice(0, 4)
      : null;
  const ratingLabel =
    isMovieCard && typeof event.vote_average === "number" && event.vote_average > 0
      ? `★ ${event.vote_average.toFixed(1)}`
      : null;
  const priceLabel = isMovieCard ? null : formatPrice(selected.price);
  const distanceLabel =
    !isMovieCard &&
    selected.distance_miles !== undefined &&
    selected.distance_miles !== null
      ? `${selected.distance_miles} mi away`
      : null;

  const descriptionText = getCardDescription(event.description, variant);

  const when = formatShowtime(selected);
  const venue = selected.venue_name || selected.location_name || "Venue TBA";
  const fullAddress = [
    selected.street_address,
    selected.city,
    [selected.state, selected.zip_code].filter(Boolean).join(" "),
  ]
    .filter(Boolean)
    .join(", ");
  const endTime = selected.end_time || selected.estimated_end_time;
  const ticketUrl = isMovieCard ? null : webUrl(selected.ticket_url);
  const detailsUrl = isMovieCard
    ? webUrl(event.tmdb_url)
    : ticketUrl
      ? null
      : webUrl(selected.source_url || selected.url);
  const actionHref = ticketUrl || detailsUrl;

  async function handleShareClick(e) {
    e?.stopPropagation?.();
    if (!onShare) return;
    const result = await onShare(event, isMovieCard ? null : selected);
    if (result?.message) {
      setShareFeedback(result);
    }
  }

  const rawOccId = isMovieCard ? null : selected.occurrence_id;
  const parsedOccId = Number(rawOccId);
  const numericOccurrenceId =
    Number.isInteger(parsedOccId) && parsedOccId > 0 ? parsedOccId : null;

  const lobbyEntry =
    numericOccurrenceId != null && lobbiesByOccurrence?.[numericOccurrenceId]
      ? lobbiesByOccurrence[numericOccurrenceId]
      : { status: "idle", lobbies: [], error: "" };
  const currentLobbies = Array.isArray(lobbyEntry.lobbies) ? lobbyEntry.lobbies : [];

  useEffect(() => {
    if (isGroupsOpen && numericOccurrenceId != null && onLoadLobbies) {
      onLoadLobbies(numericOccurrenceId, { force: true });
    }
  }, [isGroupsOpen, numericOccurrenceId, onLoadLobbies]);

  const draggingPastPrefetch = isLobbyDragging && effectiveProgress > 0.1;
  useEffect(() => {
    if (draggingPastPrefetch && !isGroupsOpen && numericOccurrenceId != null && onLoadLobbies) {
      onLoadLobbies(numericOccurrenceId);
    }
  }, [draggingPastPrefetch, isGroupsOpen, numericOccurrenceId, onLoadLobbies]);

  useEffect(() => {
    if (
      !isGroupsOpen ||
      focusLobbyId == null ||
      numericOccurrenceId == null ||
      lobbyEntry.status !== "ready"
    ) {
      return;
    }
    const targetKey = `${numericOccurrenceId}:${focusLobbyId}`;
    if (scrolledLobbyKeyRef.current === targetKey) return;
    const targetEl = focusedLobbyRef.current;
    if (!targetEl) return;
    scrolledLobbyKeyRef.current = targetKey;
    targetEl.scrollIntoView?.({ block: "nearest" });
    targetEl.focus?.({ preventScroll: true });
  }, [focusLobbyId, isGroupsOpen, lobbyEntry.status, numericOccurrenceId, currentLobbies.length]);

  async function toggleJoinGroup(lobby) {
    if (!onToggleLobbyMembership || numericOccurrenceId == null || pendingLobbyId != null) return;
    setLobbyActionError("");
    setPendingLobbyId(lobby.id);
    try {
      await onToggleLobbyMembership(numericOccurrenceId, lobby);
    } catch (err) {
      setLobbyActionError(err.message);
    } finally {
      setPendingLobbyId(null);
    }
  }

  async function handleCreateGroup(e) {
    e.preventDefault();
    if (!onCreateLobby || numericOccurrenceId == null || creatingLobby) return;
    const trimmed = newGroupName.trim();
    if (!trimmed) {
      setLobbyActionError("Enter a lobby name.");
      return;
    }
    setLobbyActionError("");
    setCreatingLobby(true);
    try {
      await onCreateLobby(numericOccurrenceId, trimmed);
      setNewGroupName("");
    } catch (err) {
      setLobbyActionError(err.message);
    } finally {
      setCreatingLobby(false);
    }
  }

  const lobbiesPanel = (
    <div
      className="inline-lobbies-panel"
      data-no-drag="true"
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
          e.stopPropagation();
        }
      }}
    >
      <div className="inline-lobbies-header">
        <div>
          <p className="paper-kicker">Showtime Lobbies</p>
          <p className="paper-attending-summary">
            <strong>{when}</strong> &middot; {venue}
          </p>
        </div>
        <button
          type="button"
          className="paper-close-btn"
          aria-label="Close groups"
          onClick={() => setGroupsVisibility(false)}
        >
          &times;
        </button>
      </div>

      <form className="paper-create-group" onSubmit={handleCreateGroup}>
        <input
          type="text"
          value={newGroupName}
          onChange={(e) => setNewGroupName(e.target.value)}
          placeholder="Name a lobby (e.g. Drinking each time a sad scene shows up)"
          maxLength={80}
          disabled={creatingLobby}
        />
        <button
          type="submit"
          className="paper-create-btn"
          disabled={creatingLobby || numericOccurrenceId == null}
        >
          {creatingLobby ? "Creating..." : "Create lobby"}
        </button>
      </form>

      {!isSignedIn && !lobbyActionError && (
        <p className="inline-lobbies-hint">Sign in from Profile to create or join a lobby.</p>
      )}

      {lobbyActionError && (
        <p className="inline-lobbies-error" role="alert">
          {lobbyActionError}
        </p>
      )}

      <div className="inline-groups-list" data-no-drag="true">
        {numericOccurrenceId == null ? (
          <p className="inline-lobbies-empty">Lobbies are unavailable for this listing.</p>
        ) : lobbyEntry.status === "loading" && currentLobbies.length === 0 ? (
          <p className="inline-lobbies-empty" role="status">
            Loading lobbies...
          </p>
        ) : lobbyEntry.status === "error" && currentLobbies.length === 0 ? (
          <div className="inline-lobbies-retry">
            <p className="inline-lobbies-error" role="alert">
              {lobbyEntry.error}
            </p>
            <button
              type="button"
              className="paper-join-btn"
              onClick={() => onLoadLobbies?.(numericOccurrenceId, { force: true })}
            >
              Retry
            </button>
          </div>
        ) : currentLobbies.length === 0 ? (
          <p className="inline-lobbies-empty">No lobbies yet</p>
        ) : (
          currentLobbies.map((group) => {
            const count = Number(group.member_count ?? 0);
            const isPending = pendingLobbyId === group.id;
            const isFocusedLobby =
              focusLobbyId != null && String(group.id) === String(focusLobbyId);
            return (
              <div
                key={group.id}
                ref={
                  isFocusedLobby
                    ? (el) => {
                        focusedLobbyRef.current = el;
                      }
                    : undefined
                }
                tabIndex={isFocusedLobby ? -1 : undefined}
                data-focused-lobby={isFocusedLobby ? "true" : undefined}
                className={`paper-group-box ${group.joined ? "joined" : ""} ${
                  isFocusedLobby ? "focused" : ""
                }`}
              >
                <div className="paper-group-info">
                  <p className="paper-group-name">{group.name}</p>
                  <p className="paper-group-meta">
                    {count} {count === 1 ? "person" : "people"} in lobby &middot; {when}
                  </p>
                </div>
                <button
                  type="button"
                  className={`paper-join-btn ${group.joined ? "joined" : ""}`}
                  aria-pressed={Boolean(group.joined)}
                  aria-label={`${group.joined ? "Leave" : "Join"} ${group.name}`}
                  disabled={isPending}
                  onClick={() => toggleJoinGroup(group)}
                >
                  {isPending ? "..." : group.joined ? "Joined ✓" : "Join"}
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );

  const showtimeSelector = screenings.length > 1 && (
    <div
      className="showtime-selector"
      data-no-drag="true"
      data-showtime-control="true"
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={handleSelectorKeyDown}
    >
      <button
        ref={prevBtnRef}
        type="button"
        className="showtime-arrow-btn"
        aria-label="Previous showtime"
        data-showtime-control="true"
        disabled={resolvedIndex === 0}
        onClick={() => selectAtIndex(resolvedIndex - 1)}
      >
        &lsaquo;
      </button>
      <span className="showtime-counter">
        {resolvedIndex + 1} of {screenings.length}
      </span>
      <button
        ref={nextBtnRef}
        type="button"
        className="showtime-arrow-btn"
        aria-label="Next showtime"
        data-showtime-control="true"
        disabled={resolvedIndex === screenings.length - 1}
        onClick={() => selectAtIndex(resolvedIndex + 1)}
      >
        &rsaquo;
      </button>
    </div>
  );

  const screeningActions = (
    <div
      className="screening-actions-row"
      data-no-drag="true"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {actionHref && (
        <a
          href={actionHref}
          target="_blank"
          rel="noopener noreferrer"
          className={`event-link ${variant === "feed" ? "compact" : ""}`}
          aria-label={`${ticketUrl ? "Get tickets for" : "View details for"} ${event.title}, ${when}, ${venue}`}
        >
          {ticketUrl ? "Get tickets" : "View details"} &rarr;
        </a>
      )}
      <button
        type="button"
        className={`groups-toggle-btn ${isGroupsOpen ? "active" : ""}`}
        aria-expanded={isGroupsOpen}
        onClick={() => setGroupsVisibility(!isGroupsOpen)}
      >
        {isGroupsOpen ? "Hide groups" : "Groups"}
      </button>
      {onShare && (
        <button
          type="button"
          className="groups-toggle-btn"
          data-no-drag="true"
          onClick={handleShareClick}
        >
          Share with friends
        </button>
      )}
    </div>
  );

  if (variant === "feed") {
    const feedCardClass = `feed-event-card ${hasImage ? "has-image" : "no-image"}`;

    return (
      <article
        ref={onCardNode || undefined}
        className={feedCardClass}
      >
        <div className="feed-card-main">
          <div className="feed-card-media">
            {hasImage ? (
              <img
                key={imageUrl}
                src={imageUrl}
                alt={event.title}
                loading="lazy"
                draggable={false}
                onError={() => setFailedUrl(imageUrl)}
              />
            ) : (
              <div className="feed-card-media-placeholder" aria-hidden="true">
                <span>{categoryLabel}</span>
              </div>
            )}
          </div>

          <div className="feed-card-body">
            <h3 className="feed-card-title">
              {onOpenEvent ? (
                <button
                  type="button"
                  className="feed-title-open-btn"
                  data-open-event-id={String(eventId)}
                  onClick={(e) =>
                    onOpenEvent(eventId, e.currentTarget, {
                      occurrenceId: screeningKey(selected, resolvedIndex),
                    })
                  }
                >
                  {event.title}
                </button>
              ) : (
                event.title
              )}
            </h3>

            <p className="feed-card-date">{when}</p>
            <p className="feed-card-venue">{venue}</p>
            {priceLabel && <p className="feed-card-price">{priceLabel}</p>}
          </div>
        </div>
      </article>
    );
  }

  const deckCardClass = `event-card-page ${hasImage ? "has-image" : "no-image"} ${
    isGroupsOpen && !isMovieCard ? "groups-open" : ""
  }`;

  return (
    <article className={deckCardClass}>
      <div className="deck-card-stage lobby-stage">
        <div
          className={`event-face ${isLobbyDragging ? "no-transition" : ""}`}
          inert={isGroupsOpen && !isMovieCard}
          aria-hidden={isGroupsOpen && !isMovieCard}
          style={{
            opacity: isMovieCard ? 1 : 1 - effectiveProgress,
            pointerEvents: isGroupsOpen && !isMovieCard ? "none" : "auto",
          }}
        >
          <div className="event-card-inner">
            <div className="event-info-column">
              <h2 className="event-title">{event.title}</h2>

              <div className="event-badges">
                {Array.isArray(event.categories) && event.categories.length > 0 ? (
                  event.categories.map((tag) => (
                    <span key={tag} className="category-badge">
                      {tag}
                    </span>
                  ))
                ) : (
                  <span className="category-badge">{categoryLabel}</span>
                )}
                {isMovieCard && event.movie_badge && (
                  <span className="meta-pill movie-source-pill">{event.movie_badge}</span>
                )}
                {releaseYear && <span className="meta-pill">{releaseYear}</span>}
                {ratingLabel && <span className="meta-pill">{ratingLabel}</span>}
                {distanceLabel && <span className="meta-pill">{distanceLabel}</span>}
              </div>

              {descriptionText && (
                <p className="event-description detail-description">
                  {descriptionText}
                </p>
              )}

              {isMovieCard ? (
                <button
                  type="button"
                  className="event-link"
                  data-no-drag="true"
                  onClick={() => onShare?.(event, null)}
                >
                  Share with friends
                </button>
              ) : (
                <div className="event-screenings">
                  <div className="screening-block">
                    {showtimeSelector}
                    <p className="event-meta">
                      <span className="meta-label">When</span>
                      <span>{when}</span>
                    </p>
                    <p className="event-meta">
                      <span className="meta-label">Where</span>
                      <span>{venue}</span>
                    </p>
                    {(variant === "deck" || variant === "detail") && (
                      <div className="detail-screening-facts">
                        {fullAddress && (
                          <p>
                            <strong>Address</strong> {fullAddress}
                          </p>
                        )}

                        {event.runtime_minutes > 0 && (
                          <p>
                            <strong>Runtime</strong> {event.runtime_minutes} minutes
                          </p>
                        )}

                        {priceLabel && (
                          <p>
                            <strong>Admission</strong> {priceLabel}
                          </p>
                        )}

                        {endTime && (
                          <p>
                            <strong>{selected.end_time ? "Ends" : "Estimated end"}</strong>{" "}
                            {formatShowtime({ start_time: endTime })}
                          </p>
                        )}

                        {selected.schedule_note && (
                          <p>
                            <strong>Schedule note</strong> {selected.schedule_note}
                          </p>
                        )}
                      </div>
                    )}
                    {screeningActions}
                    {variant === "detail" && shareFeedback?.message && (
                      <p
                        className={`inline-share-feedback ${shareFeedback.warning ? "warning" : ""}`}
                        role="status"
                      >
                        {shareFeedback.message}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>

            {hasImage && (
              <div className="event-media-column">
                <div className="event-image-frame">
                  <img
                    key={imageUrl}
                    src={imageUrl}
                    alt={event.title}
                    draggable={false}
                    onError={() => setFailedUrl(imageUrl)}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {!isMovieCard && (
          <div
            className={`lobby-face ${isLobbyDragging ? "no-transition" : ""}`}
            inert={!isGroupsOpen}
            aria-hidden={!isGroupsOpen}
            style={{
              opacity: effectiveProgress,
              transform: `translateY(${-24 * (1 - effectiveProgress)}px)`,
              pointerEvents: isGroupsOpen ? "auto" : "none",
            }}
          >
            {lobbiesPanel}
          </div>
        )}
      </div>
    </article>
  );
}
