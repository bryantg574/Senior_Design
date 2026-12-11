// frontend/src/App.jsx
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import EventCard from "./components/EventCard";
import EventDeck from "./components/EventDeck";
import EventDetailModal from "./components/EventDetailModal";
import {
  formatPrice,
  formatShowtime,
  isOccurrenceActive,
  screeningKey,
  shareOrCopyEvent,
  webUrl,
} from "./utils/eventFormat";
import {
  createInitialPickPipeline,
  feedbackCardKey,
  ingestDiscoverBatch,
  ingestLocalStagePage,
  ingestNowPlayingPage,
  markDiscoverFailed,
  markLocalStageFailed,
  markNowPlayingFailed,
  stageDateBounds,
} from "./utils/pickStages";
import "./App.css";

const API_BASE_URL = import.meta.env.DEV
  ? (import.meta.env.VITE_API_BASE_URL || "http://localhost:8000")
  : window.location.origin;
const FEEDBACK_KEY = "la-event-discovery.feedback";
const MOVIE_SAVES_KEY = "webbed.movieSaves";
const MOVIE_SHARES_KEY = "webbed.movieShares";
const PICK_SEED_KEY = "webbed.pickSeed";
const PAGE_LIMIT = 60;

async function requestSaved(method = "GET", eventId = null, signal) {
  const path = eventId == null ? "/me/saved" : `/me/saved/${encodeURIComponent(eventId)}`;

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    credentials: "include",
    headers: method === "GET" ? {} : { "X-Webbed-Request": "1" },
    signal,
  });

  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    const error = new Error(
      typeof problem?.detail === "string"
        ? problem.detail
        : `Saved request failed (${response.status}).`
    );
    error.status = response.status;
    throw error;
  }

  if (response.status === 204) return null;
  return response.json();
}

async function requestShares(method = "GET", shareId = null, payload = null, signal) {
  const path = shareId == null ? "/me/shares" : `/me/shares/${encodeURIComponent(shareId)}`;
  const headers = {};
  if (method !== "GET") headers["X-Webbed-Request"] = "1";
  if (payload != null) headers["Content-Type"] = "application/json";

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    credentials: "include",
    headers,
    body: payload != null ? JSON.stringify(payload) : undefined,
    signal,
  });

  if (!response.ok) {
    const problem = await response.json().catch(() => null);

    const error = new Error(
      typeof problem?.detail === "string"
        ? problem.detail
        : `Share request failed (${response.status}).`
    );
    error.status = response.status;
    throw error;
  }

  if (response.status === 204) return null;
  return response.json();
}

async function requestLobbyApi(path, { method = "GET", payload = null, signal } = {}) {
  const headers = {};
  if (method !== "GET") headers["X-Webbed-Request"] = "1";
  if (payload != null) headers["Content-Type"] = "application/json";
  
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    credentials: "include",
    headers,
    body: payload != null ? JSON.stringify(payload) : undefined,
    signal,
  });

  if (!response.ok) {
    const problem = await response.json().catch(() => null);

    const error = new Error(
      typeof problem?.detail === "string"
        ? problem.detail
        : `Lobby request failed (${response.status}).`
    );
    
    error.status = response.status;
    throw error;
  }

  if (response.status === 204) return null;
  return response.json();
}

const CATEGORY_FILTERS = [
  ["All Events", ""],
  ["Music", "Live Music"],
  ["Film", "Film"],
  ["Nightlife", "Party"],
  ["Arts", "Visual Arts"],
];

const NAV_TABS = [
  { id: "find", label: "Find" },
  { id: "pick", label: "Pick" },
  { id: "saved", label: "Saved" },
  { id: "about", label: "About" },
];

function eventsUrl(
  category,
  nearbySearch,
  offset = 0,
  { startDate = null, endDate = null, tags = [] } = {}
) {
  const params = new URLSearchParams({
    limit: String(PAGE_LIMIT),
    offset: String(offset),
  });
  if (category) params.set("category", category);
  for (const tag of tags || []) {
    if (tag) params.append("tag", tag);
  }
  if (nearbySearch) {
    params.set("zip", nearbySearch.zip);
    params.set("radius_miles", nearbySearch.radiusMiles);
  }
  if (startDate) params.set("start_date", startDate);
  if (endDate) params.set("end_date", endDate);
  const path = nearbySearch ? "/events/nearby" : "/events";
  return `${API_BASE_URL}${path}?${params}`;
}

function sanitizeFeedbackList(raw) {
  return Array.isArray(raw)
    ? raw.filter(
        (item) =>
          item &&
          typeof item === "object" &&
          (item.event_id !== undefined || item.card_key !== undefined)
      )
    : [];
}

function scopedStorageKey(baseKey, accountId = null) {
  return accountId == null ? baseKey : `${baseKey}.user.${accountId}`;
}

function readScopedMovieList(baseKey, accountId = null) {
  try {
    const raw = JSON.parse(localStorage.getItem(scopedStorageKey(baseKey, accountId)) || "null");
    return Array.isArray(raw)
      ? raw.filter((item) => item && typeof item === "object" && item.tmdb_id != null)
      : [];
  } catch {
    return [];
  }
}

function feedbackStorageKey(accountId = null) {
  return scopedStorageKey(FEEDBACK_KEY, accountId);
}

function readFeedback(accountId = null) {
  const key = feedbackStorageKey(accountId);
  try {
    const localRaw = JSON.parse(localStorage.getItem(key) || "null");
    const localList = sanitizeFeedbackList(localRaw);

    if (accountId == null) {
      const sessionRaw = JSON.parse(sessionStorage.getItem(FEEDBACK_KEY) || "null");
      const sessionList = sanitizeFeedbackList(sessionRaw);

      if (sessionList.length > 0) {
        const seen = new Set(
          localList.map((item) => `${item.event_id}::${item.action}::${item.occurred_at || ""}`)
        );
        const merged = [...localList];
        for (const item of sessionList) {
          const entryKey = `${item.event_id}::${item.action}::${item.occurred_at || ""}`;
          if (!seen.has(entryKey)) {
            seen.add(entryKey);
            merged.push(item);
          }
        }
        localStorage.setItem(key, JSON.stringify(merged));
        sessionStorage.removeItem(FEEDBACK_KEY);
        return merged;
      }
    }

    return localList;
  } catch {
    return [];
  }
}

function getOrCreatePickSeed() {
  try {
    const existing = sessionStorage.getItem(PICK_SEED_KEY);
    if (existing) return existing;
    const generated =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`;
    sessionStorage.setItem(PICK_SEED_KEY, generated);
    return generated;
  } catch {
    return "webbed-session-seed";
  }
}

function uniqueEventIds(rows) {
  const seen = new Set();
  const ids = [];
  for (const row of rows) {
    const id = row.event_id ?? row.id;
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function mergeOccurrences(existingRows, incomingRows) {
  const seenKeys = new Set(
    existingRows.map((row, idx) => `${row.event_id ?? row.id}::${screeningKey(row, idx)}`)
  );
  const merged = [...existingRows];
  for (let idx = 0; idx < incomingRows.length; idx += 1) {
    const row = incomingRows[idx];
    const key = `${row.event_id ?? row.id}::${screeningKey(row, idx)}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      merged.push(row);
    }
  }
  return merged;
}

function readEventIdFromUrl() {
  try {
    const val = new URLSearchParams(window.location.search).get("event");
    return val ? val.trim() : null;
  } catch {
    return null;
  }
}

function getRecordTags(record) {
  const event = record.event ?? record.screenings?.[0];
  const tags = [
    ...(Array.isArray(event?.categories) ? event.categories : []),
    event?.category,
  ];

  return tags
    .filter((tag) => typeof tag === "string")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

export default function App() {
  const [detailEventId, setDetailEventId] = useState(readEventIdFromUrl);
  const [activeTab, setActiveTab] = useState(() => (readEventIdFromUrl() ? "find" : "pick"));
  const [collection, setCollection] = useState("saved");
  const [selectedTag, setSelectedTag] = useState("");
  const [events, setEvents] = useState([]);
  const [pickSeed] = useState(getOrCreatePickSeed);
  const [feedbackByScope, setFeedbackByScope] = useState(() => ({
    guest: readFeedback(null),
  }));
  const [movieSavesByScope, setMovieSavesByScope] = useState(() => ({
    guest: readScopedMovieList(MOVIE_SAVES_KEY, null),
  }));
  const [movieSharesByScope, setMovieSharesByScope] = useState(() => ({
    guest: readScopedMovieList(MOVIE_SHARES_KEY, null),
  }));
  const [lobbiesState, setLobbiesState] = useState({ scope: "guest", byOccurrence: {} });
  const lobbyControllersRef = useRef({});
  const fetchedLobbiesRef = useRef({});
  const [category, setCategory] = useState("");
  const [findTags, setFindTags] = useState([]);
  const [availableTags, setAvailableTags] = useState([]);
  const [clockNowMs, setClockNowMs] = useState(() => Date.now());
  const [zip, setZip] = useState("");
  const [radiusMiles, setRadiusMiles] = useState("10");
  const [nearbySearch, setNearbySearch] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [totalEvents, setTotalEvents] = useState(null);
  const [error, setError] = useState(null);

  const includeMoviesInPick = !category || category === "Film";
  const [pickPipeline, setPickPipeline] = useState(() =>
    createInitialPickPipeline(includeMoviesInPick)
  );
  const pickPipelineRef = useRef(pickPipeline);
  useEffect(() => {
    pickPipelineRef.current = pickPipeline;
  }, [pickPipeline]);
  const [pickLoading, setPickLoading] = useState(true);
  const [pickLoadingMore, setPickLoadingMore] = useState(false);
  const [pickLoadMoreError, setPickLoadMoreError] = useState(null);
  const [pickError, setPickError] = useState(null);
  const pickAbortRef = useRef(null);
  const pickMoreInFlightRef = useRef(false);
  const [detailFetched, setDetailFetched] = useState({ id: null, rows: null, error: null });
  const [detailInitialOccurrenceId, setDetailInitialOccurrenceId] = useState(null);
  const [detailInitialLobbyId, setDetailInitialLobbyId] = useState(null);
  const [detailOriginTab, setDetailOriginTab] = useState("find");
  const loadMoreController = useRef(null);
  const findSentinelRef = useRef(null);
  const returnFocusElRef = useRef(null);
  const lastDetailEventIdRef = useRef(detailEventId);

  const [currentUser, setCurrentUser] = useState(null);
  const [authStatus, setAuthStatus] = useState("checking");
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const [signingIn, setSigningIn] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [authMode, setAuthMode] = useState("login");
  const isRegistering = authMode === "register";

  const accountId = authStatus === "signed-in" ? currentUser?.id : null;
  const storageScopeKey =
    authStatus === "signed-in" && accountId != null
      ? `user:${accountId}`
      : authStatus === "guest"
        ? "guest"
        : null;
  const feedback = storageScopeKey
    ? feedbackByScope[storageScopeKey] !== undefined
      ? feedbackByScope[storageScopeKey]
      : readFeedback(accountId)
    : [];
  const movieSaves = storageScopeKey
    ? movieSavesByScope[storageScopeKey] !== undefined
      ? movieSavesByScope[storageScopeKey]
      : readScopedMovieList(MOVIE_SAVES_KEY, accountId)
    : [];
  const movieShares = storageScopeKey
    ? movieSharesByScope[storageScopeKey] !== undefined
      ? movieSharesByScope[storageScopeKey]
      : readScopedMovieList(MOVIE_SHARES_KEY, accountId)
    : [];

  const [savedRevision, setSavedRevision] = useState(0);
  const [savedActionError, setSavedActionError] = useState("");
  const [savedResult, setSavedResult] = useState({
    ownerId: null,
    records: [],
    status: "idle",
    error: "",
  });
  const [sharesRevision, setSharesRevision] = useState(0);
  const [sharesResult, setSharesResult] = useState({
    ownerId: null,
    records: [],
    status: "idle",
    error: "",
  });
  const [myLobbiesRevision, setMyLobbiesRevision] = useState(0);
  const [myLobbiesActionError, setMyLobbiesActionError] = useState("");
  const [leavingMyLobbyId, setLeavingMyLobbyId] = useState(null);
  const [myLobbiesResult, setMyLobbiesResult] = useState({
    ownerId: null,
    lobbies: [],
    status: "idle",
    error: "",
  });

  useEffect(() => {
    if (accountId == null || activeTab !== "profile") return undefined;

    const controller = new AbortController();

    async function loadMyLobbies() {
      setMyLobbiesResult((previous) => ({
        ownerId: accountId,
        lobbies: previous.ownerId === accountId ? previous.lobbies : [],
        status: "loading",
        error: "",
      }));

      try {
        const data = await requestLobbyApi("/me/lobbies", { signal: controller.signal });
        if (!controller.signal.aborted) {
          setMyLobbiesResult({
            ownerId: accountId,
            lobbies: Array.isArray(data?.lobbies) ? data.lobbies : [],
            status: "ready",
            error: "",
          });
        }
      } catch (err) {
        if (controller.signal.aborted) return;

        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
          return;
        }

        setMyLobbiesResult((previous) => ({
          ...previous,
          ownerId: accountId,
          status: "error",
          error: err.message,
        }));
      }
    }

    loadMyLobbies();
    return () => controller.abort();
  }, [accountId, activeTab, myLobbiesRevision]);

  useEffect(() => {
    if (accountId == null) return undefined;

    const controller = new AbortController();

    async function loadSaved() {
      setSavedResult((previous) => ({
        ownerId: accountId,
        records: previous.ownerId === accountId ? previous.records : [],
        status: "loading",
        error: "",
      }));

      try {
        const data = await requestSaved("GET", null, controller.signal);
        if (!controller.signal.aborted) {
          setSavedResult({
            ownerId: accountId,
            records: Array.isArray(data?.saved) ? data.saved : [],
            status: "ready",
            error: "",
          });
        }
      } catch (err) {
        if (controller.signal.aborted) return;

        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
          return;
        }

        setSavedResult((previous) => ({
          ...previous,
          ownerId: accountId,
          status: "error",
          error: err.message,
        }));
      }
    }

    loadSaved();
    return () => controller.abort();
  }, [accountId, savedRevision]);

  useEffect(() => {
    if (accountId == null) return undefined;

    const controller = new AbortController();

    async function loadShares() {
      setSharesResult((previous) => ({
        ownerId: accountId,
        records: previous.ownerId === accountId ? previous.records : [],
        status: "loading",
        error: "",
      }));

      try {
        const data = await requestShares("GET", null, null, controller.signal);
        if (!controller.signal.aborted) {
          setSharesResult({
            ownerId: accountId,
            records: Array.isArray(data?.shares) ? data.shares : [],
            status: "ready",
            error: "",
          });
        }
      } catch (err) {
        if (controller.signal.aborted) return;

        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
          return;
        }

        setSharesResult((previous) => ({
          ...previous,
          ownerId: accountId,
          status: "error",
          error: err.message,
        }));
      }
    }

    loadShares();
    return () => controller.abort();
  }, [accountId, sharesRevision]);


  useEffect(() => {
    const controller = new AbortController();

    async function checkSession() {
      try {
        const response = await fetch(`${API_BASE_URL}/auth/me`, {
          credentials: "include",
          signal: controller.signal,
        });

        if (response.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
          return;
        }

        if (!response.ok) {
          throw new Error("Could not check the session");
        }

        const user = await response.json();
        setCurrentUser(user);
        setAuthStatus("signed-in");
      } catch (error) {
        if (error.name !== "AbortError") {
          setAuthStatus("error");
        }
      }
    }

    checkSession();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_BASE_URL}/event-tags`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!controller.signal.aborted && Array.isArray(data?.tags)) {
          setAvailableTags(data.tags);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (activeTab !== "find" && activeTab !== "pick") return undefined;

    const refreshClock = () => setClockNowMs(Date.now());
    const interval = window.setInterval(refreshClock, 60_000);
    const handleVisibility = () => {
      if (document.visibilityState === "visible") refreshClock();
    };

    window.addEventListener("focus", refreshClock);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshClock);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [activeTab]);

  useEffect(() => {
    const controller = new AbortController();
    loadMoreController.current?.abort();
    loadMoreController.current = null;

    async function fetchInitialPage() {
      setLoading(true);
      setLoadingMore(false);
      setLoadMoreError(null);
      setError(null);
      setHasMore(false);
      setTotalEvents(null);

      try {
        const response = await fetch(
          eventsUrl(category, nearbySearch, 0, { tags: findTags }),
          { signal: controller.signal }
        );

        if (!response.ok) {
          const problem = await response.json().catch(() => null);
          const message =
            typeof problem?.detail === "string"
              ? problem.detail
              : `Backend responded with status ${response.status}`;
          throw new Error(message);
        }

        const data = await response.json();
        const rows = Array.isArray(data) ? data : data?.events;
        if (!Array.isArray(rows)) {
          throw new Error("The API response did not contain an event list.");
        }

        if (!controller.signal.aborted) {
          setEvents(rows);
          setHasMore(Boolean(data?.has_more));
          setTotalEvents(typeof data?.total_events === "number" ? data.total_events : null);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setEvents([]);
          setError(err.message);
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    fetchInitialPage();

    return () => {
      controller.abort();
      loadMoreController.current?.abort();
      loadMoreController.current = null;
    };
  }, [category, findTags, nearbySearch, pickSeed]);

  const handleLoadMore = useCallback(async () => {
    if (loading || loadMoreController.current || !hasMore) return;

    const currentOffset = uniqueEventIds(events).length;
    const controller = new AbortController();
    loadMoreController.current = controller;
    setLoadMoreError(null);
    setLoadingMore(true);

    try {
      const response = await fetch(
        eventsUrl(category, nearbySearch, currentOffset, { tags: findTags }),
        { signal: controller.signal }
      );

      if (!response.ok) {
        const problem = await response.json().catch(() => null);
        const message =
          typeof problem?.detail === "string"
            ? problem.detail
            : `Backend responded with status ${response.status}`;
        throw new Error(message);
      }

      const data = await response.json();
      const rows = Array.isArray(data) ? data : data?.events;
      if (!Array.isArray(rows)) {
        throw new Error("The API response did not contain an event list.");
      }

      if (!controller.signal.aborted) {
        setEvents((prev) => mergeOccurrences(prev, rows));
        setHasMore(Boolean(data?.has_more));
        if (typeof data?.total_events === "number") {
          setTotalEvents(data.total_events);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setLoadMoreError(err.message);
      }
    } finally {
      if (loadMoreController.current === controller) {
        loadMoreController.current = null;
      }
      if (!controller.signal.aborted) {
        setLoadingMore(false);
      }
    }
  }, [category, events, findTags, hasMore, loading, nearbySearch]);

  const fetchLocalStage = useCallback(
    async (stage, offset, signal) => {
      const { startDate, endDate } = stageDateBounds(stage);
      const response = await fetch(
        eventsUrl(category, nearbySearch, offset, { startDate, endDate }),
        { signal }
      );
      if (!response.ok) {
        const problem = await response.json().catch(() => null);
        throw new Error(
          typeof problem?.detail === "string"
            ? problem.detail
            : `Backend responded with status ${response.status}`
        );
      }
      const data = await response.json();
      const rows = Array.isArray(data) ? data : data?.events;
      if (!Array.isArray(rows)) {
        throw new Error("The API response did not contain an event list.");
      }
      return { rows, hasMore: Boolean(data?.has_more) };
    },
    [category, nearbySearch]
  );

  const fetchNowPlaying = useCallback(async (page, signal) => {
    const response = await fetch(`${API_BASE_URL}/movies/now-playing?page=${page}`, { signal });
    if (!response.ok) {
      const problem = await response.json().catch(() => null);
      throw new Error(
        typeof problem?.detail === "string"
          ? problem.detail
          : `Now Playing responded with status ${response.status}`
      );
    }
    const data = await response.json();
    return {
      results: Array.isArray(data?.results) ? data.results : [],
      page: Number(data?.page || page),
      hasMore: Boolean(data?.has_more),
    };
  }, []);

  const fetchDiscoverBatch = useCallback(async (startPage, signal) => {
    const pages = [startPage, startPage + 1, startPage + 2].filter((p) => p <= 20);
    if (pages.length === 0) {
      return { movies: [], nextPage: startPage, hasMore: false };
    }

    const settled = await Promise.allSettled(
      pages.map(async (p) => {
        const response = await fetch(`${API_BASE_URL}/movies/discover?page=${p}`, { signal });
        if (!response.ok) {
          throw new Error(`Discover responded with status ${response.status}`);
        }
        return response.json();
      })
    );

    const seen = new Set();
    const movies = [];
    let anySucceeded = false;
    let lastPageData = null;

    for (const result of settled) {
      if (result.status !== "fulfilled") continue;
      anySucceeded = true;
      const data = result.value;
      lastPageData = data;
      for (const item of data?.results || []) {
        const id = item?.tmdb_id ?? item?.id;
        if (id != null && !seen.has(id)) {
          seen.add(id);
          movies.push(item);
        }
      }
      if (!data?.has_more) break;
    }

    if (!anySucceeded) {
      throw new Error("Could not load movie night suggestions.");
    }

    const lastPageNum = Number(lastPageData?.page || pages[pages.length - 1]);
    const totalPages = Number(lastPageData?.total_pages || lastPageNum);
    const hasMorePages = Boolean(lastPageData?.has_more) && lastPageNum < totalPages && lastPageNum < 20;

    return {
      movies,
      nextPage: lastPageNum + 1,
      hasMore: hasMorePages,
    };
  }, []);

  useEffect(() => {
    pickAbortRef.current?.abort();
    const controller = new AbortController();
    pickAbortRef.current = controller;
    pickMoreInFlightRef.current = false;

    async function loadInitialPick() {
      setPickLoading(true);
      setPickLoadingMore(false);
      setPickLoadMoreError(null);
      setPickError(null);
      setPickPipeline(createInitialPickPipeline(includeMoviesInPick));

      const tasks = [
        fetchLocalStage("soon", 0, controller.signal),
        includeMoviesInPick ? fetchNowPlaying(1, controller.signal) : Promise.resolve(null),
      ];

      const [soonResult, npResult] = await Promise.allSettled(tasks);
      if (controller.signal.aborted) return;

      const localOk = soonResult.status === "fulfilled";
      const npOk = includeMoviesInPick && npResult.status === "fulfilled";

      if (!localOk && !npOk) {
        const msg =
          soonResult.status === "rejected"
            ? soonResult.reason?.message
            : "Could not load events";
        setPickError(msg || "Could not load events");
        setPickLoading(false);
        return;
      }

      setPickPipeline((prev) => {
        let next = prev;
        if (localOk) {
          next = ingestLocalStagePage(
            next,
            "soon",
            soonResult.value.rows,
            soonResult.value.hasMore,
            pickSeed
          );
        } else {
          next = markLocalStageFailed(next, "soon");
        }

        if (includeMoviesInPick) {
          if (npOk) {
            next = ingestNowPlayingPage(
              next,
              npResult.value.results,
              npResult.value.page,
              npResult.value.hasMore,
              pickSeed
            );
          } else {
            next = markNowPlayingFailed(next);
          }
        }
        return next;
      });
      setPickLoading(false);
    }

    loadInitialPick();
    return () => {
      controller.abort();
    };
  }, [category, fetchLocalStage, fetchNowPlaying, includeMoviesInPick, nearbySearch, pickSeed]);

  const pumpPickPipeline = useCallback(async () => {
    const current = pickPipelineRef.current;
    const signal = pickAbortRef.current?.signal;
    if (
      pickLoading ||
      pickError ||
      pickMoreInFlightRef.current ||
      current.activeStage === "exhausted" ||
      signal?.aborted
    ) {
      return;
    }

    const stage = current.activeStage;
    const localBucket = current.stageLocal[stage];
    const tasks = [];

    if (localBucket && (!localBucket.fetchedInitial || localBucket.hasMore)) {
      tasks.push({
        type: "local",
        stage,
        promise: fetchLocalStage(stage, localBucket.offset, signal),
      });
    }

    if (
      current.includeMovies &&
      (stage === "soon" || stage === "coming_up") &&
      current.nowPlaying.hasMore &&
      !current.nowPlaying.failed &&
      current.nowPlaying.queue.length <= 8
    ) {
      tasks.push({
        type: "now_playing",
        promise: fetchNowPlaying(current.nowPlaying.nextPage, signal),
      });
    }

    if (
      current.includeMovies &&
      stage === "movie_night" &&
      current.discover.hasMore &&
      !current.discover.failed &&
      (!current.discover.fetchedInitial || current.discover.queue.length <= 8)
    ) {
      tasks.push({
        type: "discover",
        promise: fetchDiscoverBatch(current.discover.nextPage, signal),
      });
    }

    if (tasks.length === 0) return;

    pickMoreInFlightRef.current = true;
    setPickLoadingMore(true);
    setPickLoadMoreError(null);

    try {
      const results = await Promise.allSettled(tasks.map((t) => t.promise));
      if (signal?.aborted) return;

      let allFailed = true;
      let firstErrorMessage = null;

      setPickPipeline((prev) => {
        let next = prev;
        tasks.forEach((task, idx) => {
          const outcome = results[idx];
          if (outcome.status === "fulfilled") {
            allFailed = false;
            if (task.type === "local") {
              next = ingestLocalStagePage(
                next,
                task.stage,
                outcome.value.rows,
                outcome.value.hasMore,
                pickSeed
              );
            } else if (task.type === "now_playing") {
              next = ingestNowPlayingPage(
                next,
                outcome.value.results,
                outcome.value.page,
                outcome.value.hasMore,
                pickSeed
              );
            } else if (task.type === "discover") {
              next = ingestDiscoverBatch(
                next,
                outcome.value.movies,
                outcome.value.nextPage,
                outcome.value.hasMore,
                pickSeed
              );
            }
          } else {
            firstErrorMessage = firstErrorMessage || outcome.reason?.message;
            if (task.type === "local") {
              next = markLocalStageFailed(next, task.stage);
            } else if (task.type === "now_playing") {
              next = markNowPlayingFailed(next);
            } else if (task.type === "discover") {
              next = markDiscoverFailed(next);
            }
          }
        });
        return next;
      });

      if (allFailed && firstErrorMessage) {
        setPickLoadMoreError(firstErrorMessage);
      }
    } finally {
      pickMoreInFlightRef.current = false;
      if (!signal?.aborted) {
        setPickLoadingMore(false);
      }
    }
  }, [fetchDiscoverBatch, fetchLocalStage, fetchNowPlaying, pickError, pickLoading, pickSeed]);

  const updateScopedMovieList = useCallback(
    (baseKey, setMap, nextOrUpdater) => {
      if (!storageScopeKey) return;
      setMap((prev) => {
        const current =
          prev[storageScopeKey] !== undefined
            ? prev[storageScopeKey]
            : readScopedMovieList(baseKey, accountId);
        const nextList =
          typeof nextOrUpdater === "function" ? nextOrUpdater(current) : nextOrUpdater;
        try {
          localStorage.setItem(scopedStorageKey(baseKey, accountId), JSON.stringify(nextList));
        } catch {
          // Continue in-memory if browser storage is unavailable.
        }
        return { ...prev, [storageScopeKey]: nextList };
      });
    },
    [accountId, storageScopeKey]
  );

  const saveMovieRecord = useCallback(
    (movieRow) => {
      if (!movieRow?.tmdb_id) return;
      const cardKey = `movie:${movieRow.tmdb_id}`;
      updateScopedMovieList(MOVIE_SAVES_KEY, setMovieSavesByScope, (prev) => {
        if (prev.some((item) => item.tmdb_id === movieRow.tmdb_id)) return prev;
        return [
          {
            card_key: cardKey,
            card_kind: "movie",
            tmdb_id: movieRow.tmdb_id,
            action: "interested",
            event_title: movieRow.title,
            event: movieRow,
            screenings: [],
            occurred_at: new Date().toISOString(),
          },
          ...prev,
        ];
      });
    },
    [updateScopedMovieList]
  );

  const unsaveMovieRecord = useCallback(
    (tmdbId) => {
      if (tmdbId == null) return;
      updateScopedMovieList(MOVIE_SAVES_KEY, setMovieSavesByScope, (prev) =>
        prev.filter((item) => item.tmdb_id !== tmdbId)
      );
    },
    [updateScopedMovieList]
  );

  const recordMovieShare = useCallback(
    (movieRow, action, sharedUrl) => {
      if (!movieRow?.tmdb_id) return;
      const cardKey = `movie:${movieRow.tmdb_id}`;
      updateScopedMovieList(MOVIE_SHARES_KEY, setMovieSharesByScope, (prev) => [
        {
          card_key: cardKey,
          card_kind: "movie",
          tmdb_id: movieRow.tmdb_id,
          action,
          event_title: movieRow.title,
          event: movieRow,
          screenings: [],
          shared_url: sharedUrl || movieRow.tmdb_url || null,
          occurred_at: new Date().toISOString(),
        },
        ...prev,
      ]);
    },
    [updateScopedMovieList]
  );

  const unshareMovieRecord = useCallback(
    (tmdbId, occurredAt = null) => {
      if (tmdbId == null) return;
      updateScopedMovieList(MOVIE_SHARES_KEY, setMovieSharesByScope, (prev) =>
        prev.filter(
          (item) => !(item.tmdb_id === tmdbId && (occurredAt == null || item.occurred_at === occurredAt))
        )
      );
    },
    [updateScopedMovieList]
  );

  const updateFeedback = useCallback(
    (nextOrUpdater) => {
      if (!storageScopeKey) return;
      setFeedbackByScope((prev) => {
        const current =
          prev[storageScopeKey] !== undefined ? prev[storageScopeKey] : readFeedback(accountId);
        const nextRecords =
          typeof nextOrUpdater === "function" ? nextOrUpdater(current) : nextOrUpdater;
        try {
          localStorage.setItem(feedbackStorageKey(accountId), JSON.stringify(nextRecords));
        } catch {
          // The deck continues to work when browser storage is unavailable.
        }
        return { ...prev, [storageScopeKey]: nextRecords };
      });
    },
    [accountId, storageScopeKey]
  );

  const activeLobbiesScope = storageScopeKey || "guest";
  const lobbiesByOccurrence =
    lobbiesState.scope === activeLobbiesScope ? lobbiesState.byOccurrence : {};

  const loadLobbies = useCallback(
    async (occurrenceId, { force = false } = {}) => {
      if (occurrenceId == null) return;
      const scope = activeLobbiesScope;
      const cacheKey = `${scope}::${occurrenceId}`;

      if (!force && fetchedLobbiesRef.current[cacheKey]) {
        return;
      }
      if (lobbyControllersRef.current[cacheKey]) {
        if (!force) return;
        lobbyControllersRef.current[cacheKey].abort();
      }

      const controller = new AbortController();
      lobbyControllersRef.current[cacheKey] = controller;
      fetchedLobbiesRef.current[cacheKey] = "loading";

      setLobbiesState((prev) => {
        const currentMap = prev.scope === scope ? prev.byOccurrence : {};
        const existing = currentMap[occurrenceId];
        return {
          scope,
          byOccurrence: {
            ...currentMap,
            [occurrenceId]: {
              status: "loading",
              lobbies: existing?.lobbies || [],
              error: "",
            },
          },
        };
      });

      try {
        const data = await requestLobbyApi(
          `/occurrences/${encodeURIComponent(occurrenceId)}/lobbies`,
          { signal: controller.signal }
        );
        if (!controller.signal.aborted) {
          fetchedLobbiesRef.current[cacheKey] = "ready";
          setLobbiesState((prev) => {
            const currentMap = prev.scope === scope ? prev.byOccurrence : {};
            return {
              scope,
              byOccurrence: {
                ...currentMap,
                [occurrenceId]: {
                  status: "ready",
                  lobbies: Array.isArray(data?.lobbies) ? data.lobbies : [],
                  error: "",
                },
              },
            };
          });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        delete fetchedLobbiesRef.current[cacheKey];
        setLobbiesState((prev) => {
          const currentMap = prev.scope === scope ? prev.byOccurrence : {};
          const existing = currentMap[occurrenceId];
          return {
            scope,
            byOccurrence: {
              ...currentMap,
              [occurrenceId]: {
                status: "error",
                lobbies: existing?.lobbies || [],
                error: err.message,
              },
            },
          };
        });
      } finally {
        if (lobbyControllersRef.current[cacheKey] === controller) {
          delete lobbyControllersRef.current[cacheKey];
        }
      }
    },
    [activeLobbiesScope]
  );

  const createLobby = useCallback(
    async (occurrenceId, name) => {
      if (authStatus !== "signed-in") {
        throw new Error("Sign in from Profile to create a lobby.");
      }

      const scope = activeLobbiesScope;
      let created;
      try {
        created = await requestLobbyApi(
          `/occurrences/${encodeURIComponent(occurrenceId)}/lobbies`,
          { method: "POST", payload: { name } }
        );
      } catch (err) {
        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
          throw new Error("Sign in from Profile to create a lobby.", { cause: err });
        }
        throw err;
      }

      fetchedLobbiesRef.current[`${scope}::${occurrenceId}`] = "ready";
      setLobbiesState((prev) => {
        const currentMap = prev.scope === scope ? prev.byOccurrence : {};
        const existing = currentMap[occurrenceId]?.lobbies || [];
        return {
          scope,
          byOccurrence: {
            ...currentMap,
            [occurrenceId]: {
              status: "ready",
              lobbies: [created, ...existing.filter((item) => item.id !== created.id)],
              error: "",
            },
          },
        };
      });
      setMyLobbiesRevision((value) => value + 1);
      await loadLobbies(occurrenceId, { force: true });
      return created;
    },
    [activeLobbiesScope, authStatus, loadLobbies]
  );

  const toggleLobbyMembership = useCallback(
    async (occurrenceId, lobby) => {
      if (authStatus !== "signed-in") {
        throw new Error("Sign in from Profile to join a lobby.");
      }

      const scope = activeLobbiesScope;
      const method = lobby.joined ? "DELETE" : "PUT";
      let updated;
      try {
        updated = await requestLobbyApi(
          `/lobbies/${encodeURIComponent(lobby.id)}/membership`,
          { method }
        );
      } catch (err) {
        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
          throw new Error("Sign in from Profile to join a lobby.", { cause: err });
        }
        if (err.status === 404) {
          setMyLobbiesRevision((value) => value + 1);
          await loadLobbies(occurrenceId, { force: true });
          throw new Error("That lobby no longer exists.", { cause: err });
        }
        throw err;
      }

      fetchedLobbiesRef.current[`${scope}::${occurrenceId}`] = "ready";
      setLobbiesState((prev) => {
        const currentMap = prev.scope === scope ? prev.byOccurrence : {};
        const existing = currentMap[occurrenceId]?.lobbies || [];
        const nextLobbies =
          method === "DELETE" && updated.member_count === 0
            ? existing.filter((item) => item.id !== lobby.id)
            : existing.map((item) =>
                item.id === lobby.id
                  ? {
                      ...item,
                      member_count: updated.member_count,
                      joined: updated.joined,
                    }
                  : item
              );
        return {
          scope,
          byOccurrence: {
            ...currentMap,
            [occurrenceId]: {
              status: "ready",
              lobbies: nextLobbies,
              error: "",
            },
          },
        };
      });
      if (method === "DELETE") {
        setMyLobbiesResult((previous) => ({
          ...previous,
          lobbies: previous.lobbies.filter((item) => item.lobby_id !== lobby.id),
        }));
      }
      setMyLobbiesRevision((value) => value + 1);
      await loadLobbies(occurrenceId, { force: true });
      return updated;
    },
    [activeLobbiesScope, authStatus, loadLobbies]
  );

  async function leaveMyLobby(lobby) {
    if (authStatus !== "signed-in" || leavingMyLobbyId != null) return;
    setMyLobbiesActionError("");
    setLeavingMyLobbyId(lobby.lobby_id);
    try {
      await requestLobbyApi(`/lobbies/${encodeURIComponent(lobby.lobby_id)}/membership`, {
        method: "DELETE",
      });
      setMyLobbiesResult((previous) => ({
        ...previous,
        lobbies: previous.lobbies.filter((item) => item.lobby_id !== lobby.lobby_id),
      }));
      setMyLobbiesRevision((value) => value + 1);
      if (lobby.occurrence_id != null) {
        loadLobbies(lobby.occurrence_id, { force: true });
      }
    } catch (err) {
      if (err.status === 401) {
        setCurrentUser(null);
        setAuthStatus("guest");
        return;
      }
      setMyLobbiesActionError(err.message);
    } finally {
      setLeavingMyLobbyId(null);
    }
  }

  function submitNearbySearch(event) {
    event.preventDefault();
    setNearbySearch({ zip: zip.trim(), radiusMiles });
  }

  function clearNearbySearch() {
    setZip("");
    setRadiusMiles("10");
    setNearbySearch(null);
  }

  const deleteSignedInSave = useCallback(
    async (eventId) => {
      if (authStatus === "guest") return;

      if (authStatus !== "signed-in") {
        throw new Error("Wait for Webbed to finish checking your account.");
      }

      try {
        await requestSaved("DELETE", eventId);
      } catch (err) {
        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
        }
        throw err;
      }

      setSavedResult((previous) => ({
        ...previous,
        records: previous.records.filter((item) => item.event_id !== eventId),
      }));
      setSavedRevision((value) => value + 1);
    },
    [authStatus]
  );

  async function removeSavedEvent(item) {
    setSavedActionError("");

    const isMovieItem =
      item?.card_kind === "movie" || (item?.tmdb_id != null && item?.event_id == null);
    if (isMovieItem) {
      unsaveMovieRecord(item.tmdb_id);
      updateFeedback((prev) =>
        prev.filter(
          (rec) =>
            !(
              rec.tmdb_id === item.tmdb_id &&
              (rec.action === "interested" || rec.action === "plan_to_go")
            )
        )
      );
      return;
    }

    const eventId = item?.event_id ?? item;
    if (authStatus === "guest") {
      updateFeedback((prev) =>
        prev.filter(
          (rec) =>
            !(
              rec.event_id === eventId &&
              (rec.action === "interested" || rec.action === "plan_to_go")
            )
        )
      );
      return;
    }

    if (authStatus !== "signed-in") return;

    try {
      await deleteSignedInSave(eventId);
    } catch (err) {
      setSavedActionError(err.message);
    }
  }

  const deleteSignedInShare = useCallback(
    async (shareId) => {
      if (authStatus === "guest" || shareId == null) return;

      if (authStatus !== "signed-in") {
        throw new Error("Wait for Webbed to finish checking your account.");
      }

      try {
        await requestShares("DELETE", shareId);
      } catch (err) {
        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
        }
        throw err;
      }

      setSharesResult((previous) => ({
        ...previous,
        records: previous.records.filter(
          (item) => (item.share_id ?? item.id) !== shareId
        ),
      }));
      setSharesRevision((value) => value + 1);
    },
    [authStatus]
  );

  async function removeSharedRecord(targetRecord) {
    setSavedActionError("");

    const isMovieShare =
      targetRecord?.card_kind === "movie" ||
      (targetRecord?.tmdb_id != null && targetRecord?.event_id == null);
    if (isMovieShare) {
      unshareMovieRecord(targetRecord.tmdb_id, targetRecord.occurred_at);
      updateFeedback((prev) => prev.filter((item) => item !== targetRecord));
      return;
    }

    if (authStatus === "guest") {
      updateFeedback((prev) => prev.filter((item) => item !== targetRecord));
      return;
    }

    if (authStatus !== "signed-in") return;

    const shareId = targetRecord?.share_id ?? targetRecord?.id;
    if (shareId == null) return;

    try {
      await deleteSignedInShare(shareId);
    } catch (err) {
      setSavedActionError(err.message);
    }
  }

  const restoreReturnFocus = useCallback((closedId) => {
    window.requestAnimationFrame(() => {
      if (returnFocusElRef.current?.isConnected) {
        returnFocusElRef.current.focus();
      } else if (closedId) {
        const selector = `[data-open-event-id="${CSS.escape(String(closedId))}"]`;
        document.querySelector(selector)?.focus();
      }
      returnFocusElRef.current = null;
    });
  }, []);

  useEffect(() => {
    function handlePopState(event) {
      const nextId = readEventIdFromUrl();
      if (nextId) {
        lastDetailEventIdRef.current = nextId;
        setDetailInitialOccurrenceId(event.state?.occurrenceId ?? null);
        setDetailInitialLobbyId(event.state?.lobbyId ?? null);
        setDetailOriginTab(event.state?.originTab || "find");
        setActiveTab(event.state?.originTab || "find");
        setDetailEventId(nextId);
      } else {
        const prevId = lastDetailEventIdRef.current;
        setDetailEventId(null);
        setDetailInitialOccurrenceId(null);
        setDetailInitialLobbyId(null);
        restoreReturnFocus(prevId);
      }
    }

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [restoreReturnFocus]);

  function openEventDetail(
    eventId,
    triggerEl,
    { occurrenceId = null, lobbyId = null } = {}
  ) {
    const idStr = String(eventId);
    const occStr = occurrenceId != null ? String(occurrenceId) : null;
    const lobbyStr = lobbyId != null ? String(lobbyId) : null;
    const originTab = activeTab;

    returnFocusElRef.current = triggerEl || document.activeElement;
    lastDetailEventIdRef.current = idStr;
    setDetailInitialOccurrenceId(occStr);
    setDetailInitialLobbyId(lobbyStr);
    setDetailOriginTab(originTab);

    const url = new URL(window.location.href);
    url.searchParams.set("event", idStr);
    window.history.pushState(
      { event: idStr, originTab, occurrenceId: occStr, lobbyId: lobbyStr },
      "",
      url
    );
    setDetailEventId(idStr);
  }

  const closeEventDetail = useCallback(() => {
    const prevId = detailEventId || lastDetailEventIdRef.current;
    const url = new URL(window.location.href);
    url.searchParams.delete("event");
    window.history.pushState({}, "", url);
    setDetailEventId(null);
    setDetailInitialOccurrenceId(null);
    setDetailInitialLobbyId(null);
    if (detailOriginTab === "profile" && accountId != null) {
      setMyLobbiesRevision((value) => value + 1);
    }
    setActiveTab(detailOriginTab || "find");
    restoreReturnFocus(prevId);
  }, [accountId, detailEventId, detailOriginTab, restoreReturnFocus]);

  function switchTab(nextTab) {
    if (detailEventId) {
      const url = new URL(window.location.href);
      url.searchParams.delete("event");
      window.history.replaceState({}, "", url);
      setDetailEventId(null);
      setDetailInitialOccurrenceId(null);
      setDetailInitialLobbyId(null);
    }
    setSavedActionError("");
    setMyLobbiesActionError("");
    if (nextTab === "find" || nextTab === "pick") {
      setClockNowMs(Date.now());
    }
    setActiveTab(nextTab);
  }

  const byEventId = useMemo(() => {
    const map = new Map();
    for (const occurrence of events) {
      if (!isOccurrenceActive(occurrence, clockNowMs)) continue;
      const eventId = occurrence.event_id ?? occurrence.id;
      if (!map.has(eventId)) {
        map.set(eventId, []);
      }
      map.get(eventId).push(occurrence);
    }
    return map;
  }, [clockNowMs, events]);

  const loadedDetailMatch = detailEventId
    ? [...byEventId.entries()].find(([id]) => String(id) === String(detailEventId))?.[1] ||
      feedback.find((item) => String(item.event_id) === String(detailEventId))?.screenings ||
      null
    : null;

  useEffect(() => {
    if (!detailEventId || loadedDetailMatch) return undefined;

    const controller = new AbortController();
    fetch(`${API_BASE_URL}/events/${encodeURIComponent(detailEventId)}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          const problem = await response.json().catch(() => null);
          throw new Error(
            typeof problem?.detail === "string"
              ? problem.detail
              : `Could not load event (${response.status})`
          );
        }
        return response.json();
      })
      .then((data) => {
        if (!controller.signal.aborted) {
          const rows = Array.isArray(data?.events) ? data.events : [];
          setDetailFetched({ id: detailEventId, rows, error: null });
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setDetailFetched({ id: detailEventId, rows: [], error: err.message });
        }
      });

    return () => controller.abort();
  }, [detailEventId, loadedDetailMatch]);

  const findEntries = [...byEventId];
  const findSentinelIndex = Math.max(0, findEntries.length - 8);
  const pickEntries = [];
  for (const card of pickPipeline.cards) {
    if (card.kind === "movie") {
      pickEntries.push(card.entry);
      continue;
    }
    const activeScreenings = card.entry[1].filter((occ) =>
      isOccurrenceActive(occ, clockNowMs)
    );
    if (activeScreenings.length > 0) {
      pickEntries.push([card.cardKey, activeScreenings]);
    }
  }

  const effectiveSavedStatus =
    accountId == null
      ? "idle"
      : savedResult.ownerId !== accountId
        ? "loading"
        : savedResult.status;

  const accountSavedRecords =
    savedResult.ownerId === accountId ? savedResult.records : [];

  const guestSavedRecords = feedback.filter(
    (item) =>
      (item.action === "interested" || item.action === "plan_to_go") &&
      item.card_kind !== "movie" &&
      item.event_id != null
  );

  const savedRecords =
    authStatus === "signed-in"
      ? [...movieSaves, ...accountSavedRecords]
      : authStatus === "guest"
        ? [...movieSaves, ...guestSavedRecords]
        : [];

  const serverSavedKeys = new Set([
    ...(authStatus === "signed-in"
      ? accountSavedRecords.map((item) => `event:${item.event_id}`)
      : []),
    ...movieSaves.map((item) => `movie:${item.tmdb_id}`),
  ]);

  const votedKeys = new Set(feedback.map((item) => feedbackCardKey(item)));
  const remainingCount = pickEntries.filter(
    ([cardKey]) => !votedKeys.has(cardKey) && !serverSavedKeys.has(cardKey)
  ).length;

  const effectiveSharesStatus =
    accountId == null
      ? "idle"
      : sharesResult.ownerId !== accountId
        ? "loading"
        : sharesResult.status;

  const accountSharedRecords =
    sharesResult.ownerId === accountId ? sharesResult.records : [];

  const guestSharedRecords = feedback.filter(
    (item) =>
      (item.action === "suggested" || item.action === "copied") &&
      item.card_kind !== "movie" &&
      item.event_id != null
  );

  const mergeNewestFirst = (a, b) =>
    String(b.occurred_at || "").localeCompare(String(a.occurred_at || ""));

  const sharedRecords =
    authStatus === "signed-in"
      ? [...accountSharedRecords, ...movieShares].sort(mergeNewestFirst)
      : authStatus === "guest"
        ? [...guestSharedRecords, ...movieShares].sort(mergeNewestFirst)
        : [];

  const activeCollectionStatus =
    collection === "saved" ? effectiveSavedStatus : effectiveSharesStatus;
  const activeCollectionError =
    collection === "saved" ? savedResult.error : sharesResult.error;
  const passedCount = feedback.filter((item) => item.action === "not_interested").length;

  const collectionRecords =
    collection === "saved" ? savedRecords : sharedRecords;

  const tagLabels = new Map();

  for (const record of collectionRecords) {
    for (const tag of getRecordTags(record)) {
      const key = tag.toLowerCase();
      if (!tagLabels.has(key)) tagLabels.set(key, tag);
    }
  }

  const tagOptions = [...tagLabels.entries()].sort((a, b) =>
    a[1].localeCompare(b[1])
  );

  const activeTag = tagLabels.has(selectedTag) ? selectedTag : "";

  const visibleRecords = activeTag
    ? collectionRecords.filter((record) =>
        getRecordTags(record).some((tag) => tag.toLowerCase() === activeTag)
      )
    : collectionRecords;

  // Automatically advance Pick stages and prefetch when <= 8 events remain.
  const currentPickStageBucket = pickPipeline.stageLocal[pickPipeline.activeStage];
  const needsImmediateStageFetch =
    pickPipeline.activeStage !== "exhausted" &&
    (Boolean(currentPickStageBucket && !currentPickStageBucket.fetchedInitial) ||
      (pickPipeline.activeStage === "movie_night" &&
        pickPipeline.includeMovies &&
        !pickPipeline.discover.fetchedInitial &&
        pickPipeline.discover.hasMore));

  useEffect(() => {
    if (
      activeTab !== "pick" ||
      pickLoading ||
      pickError ||
      pickPipeline.activeStage === "exhausted" ||
      Boolean(pickLoadMoreError) ||
      (!needsImmediateStageFetch && remainingCount > 8)
    ) {
      return undefined;
    }

    const timer = window.setTimeout(() => {
      pumpPickPipeline();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    activeTab,
    needsImmediateStageFetch,
    pickError,
    pickLoadMoreError,
    pickLoading,
    pickPipeline.activeStage,
    pumpPickPipeline,
    remainingCount,
  ]);

  // Automatically load the next page in Find when the eighth-from-last card enters the viewport.
  useEffect(() => {
    if (
      activeTab !== "find" ||
      loading ||
      error ||
      !hasMore ||
      Boolean(loadMoreError)
    ) {
      return undefined;
    }

    const target = findSentinelRef.current;
    if (!target || typeof IntersectionObserver === "undefined") return undefined;

    const observer = new IntersectionObserver((entriesList) => {
      if (entriesList.some((entry) => entry.isIntersecting)) {
        handleLoadMore();
      }
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [
    activeTab,
    loading,
    error,
    hasMore,
    loadMoreError,
    findEntries.length,
    category,
    nearbySearch,
    handleLoadMore,
  ]);

  const activeCategoryLabel =
    CATEGORY_FILTERS.find(([, value]) => value === category)?.[0] || "All Events";

async function handleAuthSubmit(event) {
  event.preventDefault();

  const form = new FormData(event.currentTarget);
  const payload = {
    email: form.get("email").trim(),
    password: form.get("password"),
  };

  if (isRegistering) {
    payload.username = form.get("username").trim();
  }

  setSigningIn(true);
  setLoginError("");

  try {
    const endpoint = isRegistering ? "/auth/register" : "/auth/login";
    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Webbed-Request": "1",
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json();

    if (!response.ok) {
      setLoginError(
        typeof data.detail === "string"
          ? data.detail
          : "Please check the fields and try again."
      );
      return;
    }

    setCurrentUser(data);
    setAuthStatus("signed-in");
    setAuthMode("login");
    setLogoutError("");
    setSavedActionError("");
  } catch {
    setLoginError("Couldn’t reach Webbed. Check that the API is running.");
  } finally {
    setSigningIn(false);
  }
}
  const persistPickSave = useCallback(
    async (eventId) => {
      if (authStatus === "guest") return;

      if (authStatus !== "signed-in") {
        throw new Error("Wait for Webbed to finish checking your account.");
      }

      try {
        await requestSaved("PUT", eventId);
      } catch (err) {
        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
        }
        throw err;
      }
    },
    [authStatus]
  );

  const handleSavedChanged = useCallback(() => {
    if (accountId != null) {
      setSavedRevision((value) => value + 1);
    }
  }, [accountId]);

  const persistShareRecord = useCallback(
    async (payload) => {
      if (authStatus === "guest") return null;

      if (authStatus !== "signed-in") {
        throw new Error("Wait for Webbed to finish checking your account.");
      }

      try {
        const created = await requestShares("POST", null, payload);
        setSharesRevision((value) => value + 1);
        return created;
      } catch (err) {
        if (err.status === 401) {
          setCurrentUser(null);
          setAuthStatus("guest");
        }
        throw err;
      }
    },
    [authStatus]
  );

  const handleFindShare = useCallback(
    async (eventObj, selectedScreening) => {
      if (!eventObj || !selectedScreening) return null;

      const eventId = eventObj.event_id ?? eventObj.id;
      const shareUrl =
        webUrl(selectedScreening.ticket_url) ||
        webUrl(selectedScreening.source_url) ||
        `${window.location.origin}/?event=${encodeURIComponent(eventId)}`;

      const shareText =
        `${eventObj.title} · ${formatShowtime(selectedScreening)} · ` +
        `${selectedScreening.venue_name || selectedScreening.location_name || "Venue TBA"}`;

      let action;
      try {
        action = await shareOrCopyEvent({
          title: eventObj.title,
          text: shareText,
          url: shareUrl,
        });
      } catch {
        return {
          warning: true,
          message: navigator.share ? "Could not share right now." : "Copy unavailable in this browser.",
        };
      }

      if (action === null) {
        return { warning: false, message: "Share canceled." };
      }

      if (authStatus === "signed-in") {
        const rawOccId = selectedScreening.occurrence_id;
        const parsedOccId = Number(rawOccId);
        const occIdInt = Number.isInteger(parsedOccId) && parsedOccId > 0 ? parsedOccId : null;
        try {
          await persistShareRecord({
            event_id: eventId,
            occurrence_id: occIdInt,
            action,
            shared_url: shareUrl,
          });
        } catch {
          return {
            warning: true,
            message:
              action === "copied"
                ? "Link copied, but history couldn’t be saved."
                : "Suggested to friends, but history couldn’t be saved.",
          };
        }
      } else if (authStatus === "guest") {
        const screenings = byEventId.get(eventId) || [selectedScreening];
        updateFeedback((prev) => [
          ...prev,
          {
            card_key: `event:${eventId}`,
            card_kind: "event",
            event_id: eventId,
            tmdb_id: null,
            action,
            event_title: eventObj.title || "Untitled event",
            event: eventObj,
            screenings,
            shared_occurrence_id: screeningKey(selectedScreening, 0),
            shared_url: shareUrl,
            occurred_at: new Date().toISOString(),
          },
        ]);
      }

      return {
        warning: false,
        message: action === "copied" ? "Link copied!" : "Suggested to friends!",
      };
    },
    [authStatus, byEventId, persistShareRecord, updateFeedback]
  );

  async function handleLogout() {
    setSigningOut(true);
    setLogoutError("");

    try {
      const response = await fetch(`${API_BASE_URL}/auth/logout`, {
        method: "POST",
        credentials: "include",
        headers: { "X-Webbed-Request": "1" },
      });

      if (!response.ok) {
        throw new Error("Logout failed");
      }

      setCurrentUser(null);
      setAuthStatus("guest");
      setSavedActionError("");
    } catch {
      setLogoutError("Couldn’t confirm sign-out. Please try again.");
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="webbed-shell">
      <header className="top-nav">
        <button
          type="button"
          className="brand-wordmark"
          onClick={() => switchTab("pick")}
        >
          Webbed.
        </button>

        <nav className="nav-pill-bar" aria-label="Primary navigation">
          {NAV_TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={`nav-pill-btn ${activeTab === id ? "active" : ""}`}
              aria-current={activeTab === id ? "page" : undefined}
              onClick={() => switchTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>

        <button
          type="button"
          className={`profile-icon-btn ${activeTab === "profile" ? "active" : ""}`}
          aria-label="Profile"
          aria-pressed={activeTab === "profile"}
          onClick={() => switchTab(activeTab === "profile" ? "pick" : "profile")}
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="8.25" r="3.5" stroke="currentColor" strokeWidth="1.8" />
            <path
              d="M5.25 19.25C6.35 16.05 8.95 14.5 12 14.5C15.05 14.5 17.65 16.05 18.75 19.25"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>

      <main className="main-stage">
        {activeTab === "pick" && (
          <>
            {pickLoading && (
              <section className="stage-center-page" aria-live="polite">
                <p className="status-msg" role="status">Loading events...</p>
              </section>
            )}

            {pickError && (
              <section className="stage-center-page" aria-live="assertive">
                <div className="glass-panel centered-panel">
                  <h2>Could not load events</h2>
                  <p className="panel-subtitle error-text" role="alert">{pickError}</p>
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="pill-cta"
                      onClick={() => setActiveTab("find")}
                    >
                      Check Find filters
                    </button>
                  </div>
                </div>
              </section>
            )}

            {!pickLoading && !pickError && pickEntries.length === 0 && (
              <section className="stage-center-page">
                <div className="glass-panel centered-panel">
                  <h2>No events found for this filter</h2>
                  <p className="panel-subtitle">
                    Try another category or expand your nearby search in Find.
                  </p>
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="pill-cta"
                      onClick={() => setActiveTab("find")}
                    >
                      Adjust filters in Find
                    </button>
                  </div>
                </div>
              </section>
            )}

            {!pickLoading && !pickError && pickEntries.length > 0 && (
              <EventDeck
                entries={pickEntries}
                feedback={feedback}
                serverSavedKeys={serverSavedKeys}
                savedCount={savedRecords.length}
                lobbiesByOccurrence={lobbiesByOccurrence}
                onLoadLobbies={loadLobbies}
                onCreateLobby={createLobby}
                onToggleLobbyMembership={toggleLobbyMembership}
                isSignedIn={authStatus === "signed-in"}
                loadingMore={pickLoadingMore}
                loadMoreError={pickLoadMoreError}
                onRetryLoadMore={() => {
                  setPickLoadMoreError(null);
                  pumpPickPipeline();
                }}
                onUpdateFeedback={updateFeedback}
                onSaveEvent={persistPickSave}
                onUnsaveEvent={deleteSignedInSave}
                onSavedChanged={handleSavedChanged}
                onSaveMovie={saveMovieRecord}
                onUnsaveMovie={unsaveMovieRecord}
                onRecordShare={persistShareRecord}
                onUnshareEvent={deleteSignedInShare}
                onRecordMovieShare={recordMovieShare}
                onUnshareMovie={unshareMovieRecord}
                onOpenSaved={() => switchTab("saved")}
                onResetDeck={() => updateFeedback([])}
              />
            )}
          </>
        )}

        {activeTab === "find" && (
          <section className="stage-scroll-page" aria-label="Find and browse events">
            <div className="find-feed-container">
              <header className="find-header">
                <h2>Find events around LA</h2>

                <div className="find-controls-row">
                  <label className="find-select-label">
                    Category
                    <select
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                    >
                      {CATEGORY_FILTERS.map(([label, cat]) => (
                        <option key={cat || "all"} value={cat}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="find-select-label">
                    Tags
                    <select
                      value=""
                      onChange={(e) => {
                        const tag = e.target.value;
                        if (tag) {
                          setFindTags((prev) =>
                            prev.some((existing) => existing.toLowerCase() === tag.toLowerCase())
                              ? prev
                              : [...prev, tag]
                          );
                        }
                      }}
                    >
                      <option value="">Add a tag</option>
                      {availableTags
                        .filter(
                          (tag) =>
                            !findTags.some((sel) => sel.toLowerCase() === tag.toLowerCase())
                        )
                        .map((tag) => (
                          <option key={tag} value={tag}>
                            {tag}
                          </option>
                        ))}
                    </select>
                  </label>

                  <form className="nearby-search" onSubmit={submitNearbySearch}>
                    <label>
                      ZIP code
                      <input
                        value={zip}
                        onChange={(event) => setZip(event.target.value)}
                        autoComplete="postal-code"
                        inputMode="numeric"
                        pattern="[0-9]{5}"
                        maxLength={5}
                        placeholder="90028"
                        required
                      />
                    </label>
                    <label>
                      Radius (miles)
                      <input
                        className="radius-input"
                        type="number"
                        value={radiusMiles}
                        onChange={(event) => setRadiusMiles(event.target.value)}
                        min="0.5"
                        max="100"
                        step="any"
                        required
                      />
                    </label>
                    <div className="nearby-actions">
                      <button type="submit" className="pill-cta">
                        Search nearby
                      </button>
                      {(zip || nearbySearch) && (
                        <button
                          type="button"
                          className="pill-cta secondary"
                          onClick={clearNearbySearch}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </form>
                </div>

                {findTags.length > 0 && (
                  <div className="find-selected-tags">
                    {findTags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="find-selected-tag-btn"
                        aria-label={`Remove ${tag} filter`}
                        onClick={() =>
                          setFindTags((prev) => prev.filter((item) => item !== tag))
                        }
                      >
                        {tag} &times;
                      </button>
                    ))}
                  </div>
                )}

                <p className="find-summary" role="status">
                  {loading
                    ? "Searching events..."
                    : error
                      ? `Error: ${error}`
                      : `Showing ${findEntries.length}${
                          totalEvents !== null ? ` of ${totalEvents}` : ""
                        } events in ${activeCategoryLabel}${
                          findTags.length > 0 ? ` · Tags: ${findTags.join(", ")}` : ""
                        }${
                          nearbySearch
                            ? ` within ${nearbySearch.radiusMiles} mi of ${nearbySearch.zip}`
                            : ""
                        }`}
                </p>
              </header>

              {loading && (
                <p className="status-msg" role="status">Loading events...</p>
              )}

              {!loading && error && (
                <p className="status-msg error-text" role="alert">Error: {error}</p>
              )}

              {!loading && !error && findEntries.length === 0 && (
                <div className="glass-panel centered-panel">
                  <p className="panel-subtitle">No events matched these filters.</p>
                </div>
              )}

              {!loading && !error && findEntries.length > 0 && (
                <>
                  <div className="find-feed-grid">
                    {findEntries.map(([eventId, screenings], idx) => (
                      <EventCard
                        key={eventId}
                        onCardNode={
                          idx === findSentinelIndex && hasMore
                            ? (el) => {
                                findSentinelRef.current = el;
                              }
                            : undefined
                        }
                        event={screenings[0]}
                        screenings={screenings}
                        variant="feed"
                        lobbiesByOccurrence={lobbiesByOccurrence}
                        onLoadLobbies={loadLobbies}
                        onCreateLobby={createLobby}
                        onToggleLobbyMembership={toggleLobbyMembership}
                        onShare={handleFindShare}
                        isSignedIn={authStatus === "signed-in"}
                        onOpenEvent={openEventDetail}
                      />
                    ))}
                  </div>

                  {loadingMore && (
                    <div className="load-more-row">
                      <p className="status-msg" role="status">Loading more events...</p>
                    </div>
                  )}

                  {loadMoreError && (
                    <div className="load-more-row" role="alert">
                      <div className="glass-panel load-more-error-pill">
                        <span>Could not load more events: {loadMoreError}</span>
                        <button
                          type="button"
                          className="pill-cta"
                          disabled={loadingMore}
                          onClick={handleLoadMore}
                        >
                          Retry
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </section>
        )}

        {activeTab === "saved" && (
          <section className="stage-scroll-page" aria-label="Saved and shared events">
            <div className="saved-container">
              <div className="saved-header">
                <h2>{collection === "saved" ? "Saved Events" : "Shared Events"}</h2>
                <p className="panel-subtitle">
                  {authStatus === "checking" ||
                  (authStatus === "signed-in" &&
                    activeCollectionStatus === "loading" &&
                    collectionRecords.length === 0)
                    ? `Loading ${collection} events...`
                    : collection === "saved"
                      ? `${savedRecords.length} ${savedRecords.length === 1 ? "event" : "events"} saved`
                      : `${sharedRecords.length} ${sharedRecords.length === 1 ? "event" : "events"} shared`}
                </p>
              </div>

              <div className="saved-controls">
                <label>
                  Collection
                  <select
                    value={collection}
                    onChange={(e) => {
                      setCollection(e.target.value);
                      setSelectedTag("");
                      setSavedActionError("");
                    }}
                  >
                    <option value="saved">Saved ({savedRecords.length})</option>
                    <option value="shared">Shared ({sharedRecords.length})</option>
                  </select>
                </label>

                <label>
                  Tag
                  <select
                    value={activeTag}
                    onChange={(e) => setSelectedTag(e.target.value)}
                  >
                    <option value="">All tags</option>
                    {tagOptions.map(([key, label]) => (
                      <option key={key} value={key}>{label}</option>
                    ))}
                  </select>
                </label>
              </div>

              {savedActionError && (
                <p className="panel-subtitle error-text" role="alert">
                  {savedActionError}
                </p>
              )}

              {authStatus === "checking" ? (
                <div className="glass-panel centered-panel">
                  <p className="panel-subtitle" role="status">Checking your account…</p>
                </div>
              ) : authStatus === "signed-in" &&
                activeCollectionStatus === "loading" &&
                collectionRecords.length === 0 ? (
                <div className="glass-panel centered-panel">
                  <p className="panel-subtitle" role="status">
                    Loading your {collection} events…
                  </p>
                </div>
              ) : authStatus === "signed-in" && activeCollectionStatus === "error" ? (
                <div className="glass-panel centered-panel">
                  <p className="panel-subtitle error-text" role="alert">
                    Could not load {collection} events: {activeCollectionError}
                  </p>
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="pill-cta"
                      onClick={() =>
                        collection === "saved"
                          ? setSavedRevision((value) => value + 1)
                          : setSharesRevision((value) => value + 1)
                      }
                    >
                      Retry
                    </button>
                  </div>
                </div>
              ) : visibleRecords.length === 0 ? (
                <div className="glass-panel centered-panel">
                  <p className="panel-subtitle">
                    {collectionRecords.length === 0
                      ? collection === "saved"
                        ? "You haven’t saved any events yet."
                        : "You haven’t shared any events yet."
                      : "No events in this collection match the selected tag."}
                  </p>
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="pill-cta"
                      onClick={() => switchTab("pick")}
                    >
                      Discover events in Pick
                    </button>
                  </div>
                </div>
              ) : (
                <div className="saved-grid">
                  {visibleRecords.map((item, idx) => {
                    const isMovieItem =
                      item.card_kind === "movie" || (item.tmdb_id != null && item.event_id == null);
                    const fallbackScreenings = !isMovieItem ? byEventId.get(item.event_id) || [] : [];
                    const screenings = isMovieItem
                      ? []
                      : Array.isArray(item.screenings)
                        ? item.screenings
                        : fallbackScreenings;

                    if (collection === "shared") {
                      const matchedScreening =
                        !isMovieItem && item.shared_occurrence_id
                          ? screenings.find(
                              (s, sIdx) =>
                                screeningKey(s, sIdx) === String(item.shared_occurrence_id)
                            ) || screenings[0]
                          : screenings[0];
                      const primary = matchedScreening || item.event || screenings[0] || {};
                      const title = primary.title || item.event_title || "Untitled event";
                      const imageUrl = webUrl(primary.image_url);
                      const hasShowtime = Boolean(matchedScreening);
                      const when = hasShowtime ? formatShowtime(matchedScreening) : null;
                      const venue = hasShowtime
                        ? matchedScreening.venue_name ||
                          matchedScreening.location_name ||
                          "Venue TBA"
                        : null;
                      const price = hasShowtime ? formatPrice(matchedScreening.price) : null;
                      const ticketUrl = hasShowtime ? webUrl(matchedScreening.ticket_url) : null;
                      const detailsUrl = ticketUrl
                        ? null
                        : hasShowtime
                          ? webUrl(matchedScreening.source_url || matchedScreening.url)
                          : null;
                      const href =
                        webUrl(item.shared_url) ||
                        webUrl(primary.tmdb_url) ||
                        ticketUrl ||
                        detailsUrl;
                      const statusBadge = item.action === "copied" ? "Copied link" : "Shared";

                      return (
                        <article
                          key={`shared-${item.share_id ?? item.card_key ?? `${item.event_id ?? item.tmdb_id}-${item.occurred_at || idx}`}`}
                          className="glass-panel saved-item"
                        >
                          {imageUrl && (
                            <img
                              src={imageUrl}
                              alt={title}
                              className="saved-thumb"
                              onError={(event) => {
                                event.currentTarget.hidden = true;
                              }}
                            />
                          )}
                          <div className="saved-item-body">
                            <div className="event-badges">
                              <span className="category-badge">
                                {primary.category || primary.categories?.[0] || "Event"}
                              </span>
                              {isMovieItem && primary.movie_badge && (
                                <span className="meta-pill movie-source-pill">
                                  {primary.movie_badge}
                                </span>
                              )}
                              <span className="share-status-badge">{statusBadge}</span>
                            </div>
                            <h3>{title}</h3>

                            <div className="saved-showtimes-list">
                              {isMovieItem ? (
                                <div className="saved-showtime-row">
                                  <div className="saved-showtime-meta">
                                    <span className="saved-showtime-venue">
                                      {primary.movie_source === "now_playing"
                                        ? "Now playing in the US"
                                        : "Movie night pick"}
                                    </span>
                                  </div>
                                  {href && (
                                    <a
                                      href={href}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="event-link compact"
                                      aria-label={`View ${title} on TMDB`}
                                    >
                                      Details &rarr;
                                    </a>
                                  )}
                                </div>
                              ) : hasShowtime ? (
                                <div className="saved-showtime-row">
                                  <div className="saved-showtime-meta">
                                    <span className="saved-showtime-when">{when}</span>
                                    <span className="saved-showtime-venue">
                                      {venue}
                                      {price ? ` · ${price}` : ""}
                                    </span>
                                  </div>
                                  {href && (
                                    <a
                                      href={href}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="event-link compact"
                                      aria-label={`${ticketUrl ? "Get tickets for" : "View details for"} ${title}, ${when}, ${venue}`}
                                    >
                                      {ticketUrl ? "Tickets" : "Details"} &rarr;
                                    </a>
                                  )}
                                </div>
                              ) : href ? (
                                <div className="saved-showtime-row">
                                  <div className="saved-showtime-meta">
                                    <span className="saved-showtime-venue">
                                      No upcoming showtimes.
                                    </span>
                                  </div>
                                  <a
                                    href={href}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="event-link compact"
                                    aria-label={`Open shared link for ${title}`}
                                  >
                                    Open link &rarr;
                                  </a>
                                </div>
                              ) : (
                                <p className="saved-no-showtimes">No upcoming showtimes.</p>
                              )}
                            </div>

                            <div className="saved-item-actions">
                              <button
                                type="button"
                                className="remove-saved-btn"
                                onClick={() => removeSharedRecord(item)}
                              >
                                Remove
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    }

                    const primary = item.event || screenings[0] || fallbackScreenings[0] || {};
                    const title = primary.title || item.event_title || "Untitled event";
                    const imageUrl = webUrl(primary.image_url);
                    const movieHref = isMovieItem ? webUrl(primary.tmdb_url) : null;

                    return (
                      <article
                        key={`saved-${isMovieItem ? `movie-${item.tmdb_id}` : item.event_id}`}
                        className="glass-panel saved-item"
                      >
                        {imageUrl && (
                          <img
                            src={imageUrl}
                            alt={title}
                            className="saved-thumb"
                            onError={(event) => {
                              event.currentTarget.hidden = true;
                            }}
                          />
                        )}
                        <div className="saved-item-body">
                          <div className="event-badges">
                            <span className="category-badge">
                              {primary.category || primary.categories?.[0] || "Event"}
                            </span>
                            {isMovieItem && primary.movie_badge && (
                              <span className="meta-pill movie-source-pill">
                                {primary.movie_badge}
                              </span>
                            )}
                            {screenings.length > 1 && (
                              <span className="meta-pill">
                                {screenings.length} showtimes
                              </span>
                            )}
                          </div>
                          <h3>{title}</h3>

                          <div className="saved-showtimes-list">
                            {isMovieItem ? (
                              <div className="saved-showtime-row">
                                <div className="saved-showtime-meta">
                                  <span className="saved-showtime-venue">
                                    {primary.movie_source === "now_playing"
                                      ? "Now playing in the US"
                                      : "Movie night pick"}
                                  </span>
                                </div>
                                {movieHref && (
                                  <a
                                    href={movieHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="event-link compact"
                                    aria-label={`View ${title} on TMDB`}
                                  >
                                    Details &rarr;
                                  </a>
                                )}
                              </div>
                            ) : screenings.length === 0 ? (
                              <p className="saved-no-showtimes">No upcoming showtimes.</p>
                            ) : (
                              screenings.map((screening, sIdx) => {
                                const when = formatShowtime(screening);
                                const venue =
                                  screening.venue_name || screening.location_name || "Venue TBA";
                                const price = formatPrice(screening.price);
                                const ticketUrl = webUrl(screening.ticket_url);
                                const detailsUrl = ticketUrl
                                  ? null
                                  : webUrl(screening.source_url || screening.url);
                                const href = ticketUrl || detailsUrl;

                                return (
                                  <div
                                    key={screeningKey(screening, sIdx)}
                                    className="saved-showtime-row"
                                  >
                                    <div className="saved-showtime-meta">
                                      <span className="saved-showtime-when">{when}</span>
                                      <span className="saved-showtime-venue">
                                        {venue}
                                        {price ? ` · ${price}` : ""}
                                      </span>
                                    </div>
                                    {href && (
                                      <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="event-link compact"
                                        aria-label={`${ticketUrl ? "Get tickets for" : "View details for"} ${title}, ${when}, ${venue}`}
                                      >
                                        {ticketUrl ? "Tickets" : "Details"} &rarr;
                                      </a>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>

                          <div className="saved-item-actions">
                            <button
                              type="button"
                              className="remove-saved-btn"
                              onClick={() => removeSavedEvent(item)}
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        )}

        {activeTab === "about" && (
          <section className="stage-center-page" aria-label="About Webbed">
            <div className="glass-panel centered-panel">
              <h2>About Webbed.</h2>
              <p className="panel-subtitle">
                Webbed helps you discover local concerts, film screenings, nightlife, and arts
                events across Los Angeles without endless scrolling.
              </p>
              <p className="panel-subtitle">
                In Pick, swipe left to pass, right to save for later, up to suggest to friends, and
                down to join showtime lobbies. Or browse everything directly in Find.
              </p>
              <div className="panel-actions">
                <button
                  type="button"
                  className="pill-cta"
                  onClick={() => switchTab("pick")}
                >
                  Start Picking
                </button>
              </div>
            </div>
          </section>
        )}

        {activeTab === "profile" && (
          <section className="stage-center-page" aria-label="Profile and session stats">
            <div className="glass-panel centered-panel">
              <h2>Your Session</h2>
              {authStatus === "checking" && <p>Checking your account…</p>}
              {authStatus === "signed-in" && (
                <div>
                  <p>Hi, {currentUser.username}</p>

                  <button
                    type="button"
                    className="pill-cta secondary"
                    onClick={handleLogout}
                    disabled={signingOut}
                  >
                    {signingOut ? "Signing out…" : "Sign out"}
                  </button>

                  {logoutError && <p role="alert">{logoutError}</p>}
                </div>
              )}
              {authStatus === "guest" && (
                <form key={authMode} onSubmit={handleAuthSubmit}>
                  {isRegistering && (
                    <label>
                      Username
                      <input
                        name="username"
                        autoComplete="username"
                        minLength={3}
                        maxLength={32}
                        required
                      />
                    </label>
                  )}

                  <label>
                    Email
                    <input
                      name="email"
                      type="email"
                      autoComplete={isRegistering ? "email" : "username"}
                      required
                    />
                  </label>

                  <label>
                    Password
                    <input
                      name="password"
                      type="password"
                      autoComplete={isRegistering ? "new-password" : "current-password"}
                      minLength={isRegistering ? 15 : undefined}
                      maxLength={isRegistering ? 128 : undefined}
                      required
                    />
                  </label>

                  {isRegistering && <p>Use a password between 15 and 128 characters.</p>}
                  {loginError && <p role="alert">{loginError}</p>}

                  <div className="panel-actions">
                    <button type="submit" className="pill-cta" disabled={signingIn}>
                      {signingIn
                        ? "Please wait…"
                        : isRegistering ? "Create account" : "Sign in"}
                    </button>

                    <button
                      type="button"
                      className="pill-cta secondary"
                      disabled={signingIn}
                      onClick={() => {
                        setLoginError("");
                        setAuthMode(isRegistering ? "login" : "register");
                      }}
                    >
                      {isRegistering ? "Back to sign in" : "Create an account"}
                    </button>
                  </div>
                </form>
              )}              
              {authStatus === "error" && <p>Couldn’t reach the API to check your account.</p>}
              <p className="panel-subtitle">
                Active filter: {activeCategoryLabel}
                {nearbySearch
                  ? ` · Within ${nearbySearch.radiusMiles} mi of ${nearbySearch.zip}`
                  : " · All Los Angeles"}
              </p>

              <div className="profile-stats">
                <div className="stat-box">
                  <span className="stat-value">{savedRecords.length}</span>
                  <span className="stat-label">Saved</span>
                </div>
                <div className="stat-box">
                  <span className="stat-value">{sharedRecords.length}</span>
                  <span className="stat-label">Shared</span>
                </div>
                <div className="stat-box">
                  <span className="stat-value">{passedCount}</span>
                  <span className="stat-label">Passed</span>
                </div>
              </div>

              <div className="panel-actions">
                <button
                  type="button"
                  className="pill-cta"
                  onClick={() => setActiveTab("pick")}
                >
                  Back to Pick
                </button>
                {feedback.length > 0 && (
                  <button
                    type="button"
                    className="pill-cta secondary"
                    onClick={() => updateFeedback([])}
                  >
                    Reset swiped events
                  </button>
                )}
              </div>

              {authStatus === "signed-in" && (
                <div className="profile-my-lobbies" aria-label="My lobbies">
                  <h3>My lobbies</h3>
                  {myLobbiesActionError && (
                    <p className="panel-subtitle error-text" role="alert">
                      {myLobbiesActionError}
                    </p>
                  )}
                  {myLobbiesResult.ownerId !== accountId ||
                  (myLobbiesResult.status === "loading" && myLobbiesResult.lobbies.length === 0) ? (
                    <p className="panel-subtitle" role="status">
                      Loading your lobbies...
                    </p>
                  ) : myLobbiesResult.status === "error" ? (
                    <div className="profile-lobbies-error">
                      <p className="panel-subtitle error-text" role="alert">
                        Could not load your lobbies: {myLobbiesResult.error}
                      </p>
                      <button
                        type="button"
                        className="pill-cta secondary"
                        onClick={() => setMyLobbiesRevision((value) => value + 1)}
                      >
                        Retry
                      </button>
                    </div>
                  ) : myLobbiesResult.lobbies.length === 0 ? (
                    <p className="panel-subtitle">You haven&rsquo;t joined any lobbies yet.</p>
                  ) : (
                    <div className="profile-lobbies-list">
                      {myLobbiesResult.lobbies.map((lobby) => {
                        const when = formatShowtime({
                          start_time: lobby.start_time,
                          local_date: lobby.local_date,
                        });
                        const venue = lobby.venue_name || "Venue TBA";
                        const count = Number(lobby.member_count ?? 0);
                        return (
                          <div key={lobby.lobby_id} className="profile-lobby-item">
                            <div className="profile-lobby-info">
                              <div className="profile-lobby-heading">
                                <span className="profile-lobby-name">{lobby.lobby_name}</span>
                                {lobby.is_creator && (
                                  <span className="meta-pill">Creator</span>
                                )}
                              </div>
                              <p className="profile-lobby-event">{lobby.event_title}</p>
                              <p className="profile-lobby-meta">
                                {when} &middot; {venue} &middot; {count}{" "}
                                {count === 1 ? "person" : "people"} in lobby
                              </p>
                            </div>
                            <div className="profile-lobby-actions">
                              <button
                                type="button"
                                className="remove-saved-btn"
                                onClick={(e) =>
                                  openEventDetail(lobby.event_id, e.currentTarget, {
                                    occurrenceId: lobby.occurrence_id,
                                    lobbyId: lobby.lobby_id,
                                  })
                                }
                              >
                                Open lobby
                              </button>
                              <button
                                type="button"
                                className="remove-saved-btn"
                                disabled={leavingMyLobbyId === lobby.lobby_id}
                                onClick={() => leaveMyLobby(lobby)}
                              >
                                {leavingMyLobbyId === lobby.lobby_id ? "Leaving..." : "Leave"}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      {detailEventId &&
        createPortal(
          <EventDetailModal
            key={`${detailEventId}:${detailInitialOccurrenceId || ""}:${detailInitialLobbyId || ""}`}
            eventId={detailEventId}
            initialOccurrenceId={detailInitialOccurrenceId}
            initialLobbyId={detailInitialLobbyId}
            originTab={detailOriginTab}
            screenings={
              loadedDetailMatch ||
              (detailFetched.id === detailEventId ? detailFetched.rows : null)
            }
            loading={!loadedDetailMatch && detailFetched.id !== detailEventId}
            error={
              !loadedDetailMatch && detailFetched.id === detailEventId
                ? detailFetched.error
                : null
            }
            lobbiesByOccurrence={lobbiesByOccurrence}
            onLoadLobbies={loadLobbies}
            onCreateLobby={createLobby}
            onToggleLobbyMembership={toggleLobbyMembership}
            onShare={handleFindShare}
            isSignedIn={authStatus === "signed-in"}
            onClose={closeEventDetail}
          />,
          document.body
        )}
    </div>
  );
}
