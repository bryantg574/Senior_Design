import { seededScore } from "./eventFormat";

export const NOW_PLAYING_STAGE_CAP = 20;

const LA_DATE_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Return YYYY-MM-DD in Los_Angeles offset by offsetDays. */
export function laDatePlusDays(offsetDays = 0, now = new Date()) {
  const parts = LA_DATE_FMT.formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  const day = Number(parts.find((p) => p.type === "day")?.value);
  const target = new Date(Date.UTC(year, month - 1, day + offsetDays));
  return target.toISOString().slice(0, 10);
}

/** Return the [startDate, endDate] inclusive LA calendar bounds for a Pick stage. */
export function stageDateBounds(stage, now = new Date()) {
  if (stage === "soon") {
    return { startDate: laDatePlusDays(0, now), endDate: laDatePlusDays(14, now) };
  }
  if (stage === "coming_up") {
    return { startDate: laDatePlusDays(15, now), endDate: laDatePlusDays(27, now) };
  }
  return {
    startDate: laDatePlusDays(28, now),
    endDate: laDatePlusDays(29, now),
  };
}

/** Stable card identity key across local events and standalone movies. */
export function feedbackCardKey(item) {
  if (!item) return "";
  if (item.card_key) return String(item.card_key);
  if (item.tmdb_id != null && item.event_id == null) return `movie:${item.tmdb_id}`;
  return `event:${item.event_id}`;
}

export function extractEventTmdbId(row) {
  if (!row || row.external_source !== "tmdb" || !row.external_id) return null;
  const parsed = Number(row.external_id);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Group raw occurrence rows into Map<eventId, screenings[]> preserving API order. */
export function groupOccurrencesByEvent(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const id = row.event_id ?? row.id;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(row);
  }
  return map;
}

/** Build a standalone movie card entry matching EventCard/EventDeck expectations. */
export function makeStandaloneMovieEntry(movie, sourceKind) {
  const tmdbId = movie.tmdb_id ?? movie.id;
  const cardKey = `movie:${tmdbId}`;
  const label = sourceKind === "now_playing" ? "Now playing in the US" : "Movie night pick";
  const categories =
    Array.isArray(movie.categories) && movie.categories.length > 0 ? movie.categories : ["Film"];

  const movieRow = {
    id: cardKey,
    kind: "movie",
    movie_source: sourceKind,
    movie_badge: label,
    tmdb_id: tmdbId,
    title: movie.title || "Untitled movie",
    description: movie.overview || movie.description || "",
    image_url: movie.image_url || null,
    categories,
    category: movie.category || categories[0] || "Film",
    release_date: movie.release_date || null,
    vote_average: movie.vote_average ?? null,
    vote_count: movie.vote_count ?? null,
    external_source: "tmdb",
    external_id: String(tmdbId),
    tmdb_url: movie.tmdb_url || `https://www.themoviedb.org/movie/${tmdbId}`,
  };

  return {
    cardKey,
    kind: "movie",
    tmdbId,
    entry: [cardKey, [movieRow]],
  };
}

export function createInitialPickPipeline(includeMovies = true) {
  return {
    includeMovies,
    activeStage: "soon", // "soon" | "coming_up" | "movie_night" | "exhausted"
    stageLocal: {
      soon: {
        queue: [],
        offset: 0,
        hasMore: true,
        fetchedInitial: false,
        failed: false,
        emittedCount: 0,
      },
      coming_up: {
        queue: [],
        offset: 0,
        hasMore: true,
        fetchedInitial: false,
        failed: false,
        emittedCount: 0,
      },
      movie_night: {
        queue: [],
        offset: 0,
        hasMore: true,
        fetchedInitial: false,
        failed: false,
        emittedCount: 0,
      },
    },
    nowPlaying: {
      queue: [],
      nextPage: 1,
      hasMore: includeMovies,
      failed: false,
      emittedInSoon: 0,
      emittedInComingUp: 0,
    },
    discover: {
      queue: [],
      nextPage: 1,
      hasMore: includeMovies,
      fetchedInitial: false,
      failed: false,
    },
    cards: [], // [{ cardKey, kind, eventId?, tmdbId?, entry: [cardKey, screenings] }]
    seenCardKeys: new Set(),
    seenEventIds: new Set(),
    seenTmdbIds: new Set(),
    knownLocalTmdbIds: new Set(),
    localSinceMovie: 0,
    discoverTurnNext: true,
  };
}

function clonePipeline(prev) {
  return {
    ...prev,
    stageLocal: {
      soon: { ...prev.stageLocal.soon, queue: [...prev.stageLocal.soon.queue] },
      coming_up: { ...prev.stageLocal.coming_up, queue: [...prev.stageLocal.coming_up.queue] },
      movie_night: { ...prev.stageLocal.movie_night, queue: [...prev.stageLocal.movie_night.queue] },
    },
    nowPlaying: { ...prev.nowPlaying, queue: [...prev.nowPlaying.queue] },
    discover: { ...prev.discover, queue: [...prev.discover.queue] },
    cards: [...prev.cards],
    seenCardKeys: new Set(prev.seenCardKeys),
    seenEventIds: new Set(prev.seenEventIds),
    seenTmdbIds: new Set(prev.seenTmdbIds),
    knownLocalTmdbIds: new Set(prev.knownLocalTmdbIds),
  };
}

/** Add a fetched local page for stage, shuffling incoming distinct events with pickSeed. */
export function ingestLocalStagePage(prev, stage, rows, hasMore, pickSeed) {
  const next = clonePipeline(prev);
  const bucket = next.stageLocal[stage];
  const grouped = groupOccurrencesByEvent(rows);
  const existingQueueEventIds = new Set(bucket.queue.map((item) => item.eventId));

  const incomingEntries = [];
  for (const [eventId, screenings] of grouped.entries()) {
    const tmdbId = extractEventTmdbId(screenings[0]);
    if (tmdbId != null) {
      next.knownLocalTmdbIds.add(tmdbId);
    }
    if (
      next.seenEventIds.has(eventId) ||
      existingQueueEventIds.has(eventId) ||
      (tmdbId != null && next.seenTmdbIds.has(tmdbId))
    ) {
      continue;
    }
    incomingEntries.push({
      cardKey: `event:${eventId}`,
      kind: "event",
      eventId,
      tmdbId,
      entry: [`event:${eventId}`, screenings],
    });
  }

  incomingEntries.sort((a, b) => seededScore(pickSeed, a.cardKey) - seededScore(pickSeed, b.cardKey));

  bucket.queue.push(...incomingEntries);
  bucket.offset += grouped.size;
  bucket.hasMore = Boolean(hasMore);
  bucket.fetchedInitial = true;
  bucket.failed = false;

  return advancePickPipeline(next);
}

/** Mark a local stage load as failed so Pick can still continue with available cards/movies. */
export function markLocalStageFailed(prev, stage) {
  const next = clonePipeline(prev);
  const bucket = next.stageLocal[stage];
  bucket.fetchedInitial = true;
  bucket.hasMore = false;
  bucket.failed = true;
  return advancePickPipeline(next);
}

/** Add fetched Now Playing movies (shuffled within page using pickSeed). */
export function ingestNowPlayingPage(prev, movies, page, hasMore, pickSeed) {
  const next = clonePipeline(prev);
  const existingIds = new Set(next.nowPlaying.queue.map((m) => m.tmdbId));
  const incoming = [];

  for (const movie of movies || []) {
    const tmdbId = movie.tmdb_id ?? movie.id;
    if (
      tmdbId == null ||
      next.seenTmdbIds.has(tmdbId) ||
      existingIds.has(tmdbId)
    ) {
      continue;
    }
    existingIds.add(tmdbId);
    incoming.push(makeStandaloneMovieEntry(movie, "now_playing"));
  }

  incoming.sort((a, b) => seededScore(pickSeed, `np:${a.tmdbId}`) - seededScore(pickSeed, `np:${b.tmdbId}`));
  next.nowPlaying.queue.push(...incoming);
  next.nowPlaying.nextPage = Math.max(next.nowPlaying.nextPage, page + 1);
  next.nowPlaying.hasMore = Boolean(hasMore);
  next.nowPlaying.failed = false;

  return advancePickPipeline(next);
}

export function markNowPlayingFailed(prev) {
  const next = clonePipeline(prev);
  next.nowPlaying.hasMore = false;
  next.nowPlaying.failed = true;
  return advancePickPipeline(next);
}

/** Add a fetched batch of Discover movies (deduplicated & shuffled using pickSeed). */
export function ingestDiscoverBatch(prev, movies, nextPage, hasMore, pickSeed) {
  const next = clonePipeline(prev);
  const existingIds = new Set(next.discover.queue.map((m) => m.tmdbId));
  const incoming = [];

  for (const movie of movies || []) {
    const tmdbId = movie.tmdb_id ?? movie.id;
    if (
      tmdbId == null ||
      next.seenTmdbIds.has(tmdbId) ||
      existingIds.has(tmdbId)
    ) {
      continue;
    }
    existingIds.add(tmdbId);
    incoming.push(makeStandaloneMovieEntry(movie, "discover"));
  }

  incoming.sort(
    (a, b) => seededScore(pickSeed, `discover:${a.tmdbId}`) - seededScore(pickSeed, `discover:${b.tmdbId}`)
  );
  next.discover.queue.push(...incoming);
  next.discover.nextPage = nextPage;
  next.discover.hasMore = Boolean(hasMore);
  next.discover.fetchedInitial = true;
  next.discover.failed = false;

  return advancePickPipeline(next);
}

export function markDiscoverFailed(prev) {
  const next = clonePipeline(prev);
  next.discover.fetchedInitial = true;
  next.discover.hasMore = false;
  next.discover.failed = true;
  return advancePickPipeline(next);
}

function emitCard(state, item) {
  if (!item || state.seenCardKeys.has(item.cardKey)) return false;
  if (item.kind === "event") {
    if (state.seenEventIds.has(item.eventId)) return false;
    if (item.tmdbId != null && state.seenTmdbIds.has(item.tmdbId)) return false;
    state.seenEventIds.add(item.eventId);
    if (item.tmdbId != null) state.seenTmdbIds.add(item.tmdbId);
  } else if (item.kind === "movie") {
    if (state.seenTmdbIds.has(item.tmdbId)) return false;
    state.seenTmdbIds.add(item.tmdbId);
  }
  state.seenCardKeys.add(item.cardKey);
  state.cards.push(item);
  return true;
}

function popEligibleLocal(bucket, state) {
  while (bucket.queue.length > 0) {
    const candidate = bucket.queue.shift();
    if (
      state.seenEventIds.has(candidate.eventId) ||
      (candidate.tmdbId != null && state.seenTmdbIds.has(candidate.tmdbId))
    ) {
      continue;
    }
    return candidate;
  }
  return null;
}

function popEligibleMovie(movieBucket, state) {
  while (movieBucket.queue.length > 0) {
    const candidate = movieBucket.queue.shift();
    if (
      state.seenTmdbIds.has(candidate.tmdbId) ||
      state.knownLocalTmdbIds.has(candidate.tmdbId)
    ) {
      continue;
    }
    return candidate;
  }
  return null;
}

/**
 * Append eligible cards to state.cards following the 3 stages:
 * 1) soon 0d-14d: 2 local events, then 1 Now Playing movie.
 * 2) coming_up 15d-27d: 1 local event, then 1 Now Playing movie.
 * 3) movie_night 28d+: alternating shuffled Discover movies and remaining local events.
 */
export function advancePickPipeline(state) {
  const { includeMovies, stageLocal, nowPlaying, discover } = state;

  while (state.activeStage !== "exhausted") {
    if (state.activeStage === "soon") {
      const local = stageLocal.soon;
      if (!local.fetchedInitial) break;

      const waitForNpForCard3 =
        includeMovies &&
        state.localSinceMovie >= 2 &&
        nowPlaying.emittedInSoon < NOW_PLAYING_STAGE_CAP &&
        nowPlaying.nextPage === 1 &&
        nowPlaying.queue.length === 0 &&
        nowPlaying.hasMore &&
        !nowPlaying.failed;

      if (waitForNpForCard3) break;

      if (
        includeMovies &&
        state.localSinceMovie >= 2 &&
        nowPlaying.emittedInSoon < NOW_PLAYING_STAGE_CAP
      ) {
        const movie = popEligibleMovie(nowPlaying, state);
        if (movie && emitCard(state, movie)) {
          nowPlaying.emittedInSoon += 1;
          state.localSinceMovie = 0;
          continue;
        }
      }

      const nextLocal = popEligibleLocal(local, state);
      if (nextLocal) {
        if (emitCard(state, nextLocal)) {
          local.emittedCount += 1;
          state.localSinceMovie += 1;
        }
        continue;
      }

      // Queue is empty wait if more soon local events can arrive.
      if (local.hasMore) break;

      // Finite trailing now playing allowance when soon had 0-2 local events.
      if (includeMovies && nowPlaying.emittedInSoon < NOW_PLAYING_STAGE_CAP) {
        const trailingWanted =
          local.emittedCount === 0
            ? Math.max(0, 2 - nowPlaying.emittedInSoon)
            : state.localSinceMovie > 0
              ? 1
              : 0;
        if (trailingWanted > 0) {
          if (nowPlaying.queue.length === 0 && nowPlaying.hasMore && !nowPlaying.failed) {
            break;
          }
          let added = 0;
          while (added < trailingWanted && nowPlaying.emittedInSoon < NOW_PLAYING_STAGE_CAP) {
            const movie = popEligibleMovie(nowPlaying, state);
            if (!movie) break;
            if (emitCard(state, movie)) {
              nowPlaying.emittedInSoon += 1;
              added += 1;
            }
          }
        }
      }

      state.activeStage = "coming_up";
      state.localSinceMovie = 0;
      continue;
    }

    if (state.activeStage === "coming_up") {
      const local = stageLocal.coming_up;
      if (!local.fetchedInitial) break;

      const waitForNp =
        includeMovies &&
        state.localSinceMovie >= 1 &&
        nowPlaying.emittedInComingUp < NOW_PLAYING_STAGE_CAP &&
        nowPlaying.nextPage === 1 &&
        nowPlaying.queue.length === 0 &&
        nowPlaying.hasMore &&
        !nowPlaying.failed;

      if (waitForNp) break;

      if (
        includeMovies &&
        state.localSinceMovie >= 1 &&
        nowPlaying.emittedInComingUp < NOW_PLAYING_STAGE_CAP
      ) {
        const movie = popEligibleMovie(nowPlaying, state);
        if (movie && emitCard(state, movie)) {
          nowPlaying.emittedInComingUp += 1;
          state.localSinceMovie = 0;
          continue;
        }
      }

      const nextLocal = popEligibleLocal(local, state);
      if (nextLocal) {
        if (emitCard(state, nextLocal)) {
          local.emittedCount += 1;
          state.localSinceMovie += 1;
        }
        continue;
      }

      if (local.hasMore) break;

      if (
        includeMovies &&
        state.localSinceMovie > 0 &&
        nowPlaying.emittedInComingUp < NOW_PLAYING_STAGE_CAP
      ) {
        if (nowPlaying.queue.length === 0 && nowPlaying.hasMore && !nowPlaying.failed) {
          break;
        }
        const movie = popEligibleMovie(nowPlaying, state);
        if (movie && emitCard(state, movie)) {
          nowPlaying.emittedInComingUp += 1;
        }
      }

      state.activeStage = "movie_night";
      state.localSinceMovie = 0;
      state.discoverTurnNext = true;
      continue;
    }

    if (state.activeStage === "movie_night") {
      const local = stageLocal.movie_night;
      if (!local.fetchedInitial && local.hasMore) break;
      if (includeMovies && !discover.fetchedInitial && discover.hasMore) break;

      const hasLocal = local.queue.length > 0;
      const hasDiscover = includeMovies && discover.queue.length > 0;

      if (!hasLocal && !hasDiscover) {
        if (local.hasMore || (includeMovies && discover.hasMore)) break;
        state.activeStage = "exhausted";
        break;
      }

      if (state.discoverTurnNext && includeMovies) {
        const movie = popEligibleMovie(discover, state);
        if (movie && emitCard(state, movie)) {
          state.discoverTurnNext = false;
          continue;
        }
        if (discover.hasMore && !discover.failed && discover.queue.length === 0) {
          break;
        }
        state.discoverTurnNext = false;
      }

      if (hasLocal) {
        const nextLocal = popEligibleLocal(local, state);
        if (nextLocal) {
          if (emitCard(state, nextLocal)) {
            local.emittedCount += 1;
          }
          state.discoverTurnNext = true;
          continue;
        }
      }

      if (local.hasMore && !hasDiscover) break;

      if (includeMovies) {
        const movie = popEligibleMovie(discover, state);
        if (movie && emitCard(state, movie)) {
          state.discoverTurnNext = false;
          continue;
        }
      }

      if (!local.hasMore && (!includeMovies || !discover.hasMore)) {
        state.activeStage = "exhausted";
      }
      break;
    }
  }

  return state;
}
