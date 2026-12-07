document.addEventListener("DOMContentLoaded", () => {
    const PROTOCOL_VER = 725;
    const video = document.getElementById("video");
    const splash = document.getElementById("dns-splash");
    const splashText = document.getElementById("splash-text");
    const watermark = document.getElementById("watermark");
    const offlineBadge = document.getElementById("offline-badge");

    const UA = navigator.userAgent || "";
    const isHisense = /VIDAA|Hisense/i.test(UA);
    const isWeakTV = isHisense
        || /Hikers|Android [4-8]\./i.test(UA)
        || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2)
        || (navigator.deviceMemory && navigator.deviceMemory <= 1);
    const screenW = Math.max(window.screen.width || 0, window.innerWidth || 0) * (window.devicePixelRatio || 1);
    const prefer720 = isWeakTV || screenW < 1600;

    let useIDB = !isWeakTV && ("indexedDB" in window);
    let hls = null;
    let ws = null;
    let wsOnline = false;

    // Параметры потока и синхронизации
    let syncMode = "pll";
    let contentVersion = localStorage.getItem("dns_content_ver") || "";
    let channelBase = "/"; // папка ролика канала: "/" — «Телевизоры», "/ch/monitors/" — «Мониторы»
    let streamEpochStartMs = 0;
    let streamDurationSec = 0;
    let stills = [];
    let lastServerTargetSec = 0;
    let lastServerMsgPerfMs = 0;
    let manualOffsetMs = 0;
    let myIP = "";
    let myName = "";

    // Монотонные часы (лучший RTT за 5 минут)
    let pingSamples = []; // { atPerf, rtt, offset }
    let clockOffsetMs = 0; // serverMs ≈ performance.now() + clockOffsetMs
    let minRttMs = Infinity;
    let hasClock = false;

    // PLL, гистерезис 30/10 мс, обучение постоянному дрейфу (±12 мс)
    let rateAdjustActive = false;
    let rateAdjustDir = 0; // +1 (ускорялись), -1 (замедлялись)
    let rateSupported = true;
    let rateRetryAt = 0;
    let rateCheckStartPerf = 0;
    let rateCheckStartErr = 0;
    let lastRateDir = 0;
    let sameDirCalmStreak = 0;
    let driftLeadBiasMs = 0;
    let seekLeadSec = 0.06;
    let displayLagMs = 0;
    let lastSeekPerf = 0;

    // Телеметрия качества (для Watchdog и оценки ✅/⚠/❌)
    let totalSyncChecks = 0;
    let goodSyncChecks = 0;
    let jumpsCount = 0;
    let freezesCount = 0;
    let lastProgressTime = -1;
    let stallStreak = 0;
    let highlightTimer = null;
    let isHighlighted = true;
    let playerStarted = false;

    // ==================== IndexedDB КЭШ СЕГМЕНТОВ ====================
    const IDB_NAME = "dns_streamtv_cache";
    const IDB_STORE = "segments";
    let idbPromise = null;

    // Хранилище браузера на некоторых ТВ (LG) может «зависнуть» и не ответить никогда —
    // тогда через 2,5 с отключаем кэш и берём видео из сети, а не висим на заставке.
    function withTimeout(promise, ms, onTimeout) {
        return new Promise((resolve) => {
            let done = false;
            const t = setTimeout(() => {
                if (done) return;
                done = true;
                if (onTimeout) onTimeout();
                resolve(null);
            }, ms);
            promise.then((v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } })
                .catch(() => { if (!done) { done = true; clearTimeout(t); resolve(null); } });
        });
    }
    function disableIDB(reason) {
        if (!useIDB) return;
        useIDB = false;
        if (typeof report === "function") report("кэш браузера отключён: " + reason);
    }

    function openIDB() {
        if (!useIDB) return Promise.resolve(null);
        if (idbPromise) return idbPromise;
        idbPromise = withTimeout(new Promise((resolve) => {
            try {
                const req = indexedDB.open(IDB_NAME, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(IDB_STORE)) {
                        db.createObjectStore(IDB_STORE);
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => { disableIDB("ошибка открытия"); resolve(null); };
                req.onblocked = () => { disableIDB("хранилище заблокировано"); resolve(null); };
            } catch (e) {
                disableIDB("исключение при открытии");
                resolve(null);
            }
        }), 2500, () => disableIDB("не отвечает при открытии"));
        return idbPromise;
    }

    function idbGet(key) {
        return withTimeout(openIDB().then((db) => new Promise((resolve) => {
            if (!db) return resolve(null);
            try {
                const tx = db.transaction(IDB_STORE, "readonly");
                const req = tx.objectStore(IDB_STORE).get(key);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            } catch (e) { resolve(null); }
        })), 2500, () => disableIDB("не отвечает при чтении"));
    }

    function idbPut(key, arrayBuffer) {
        return openIDB().then((db) => {
            if (!db) return;
            try {
                const tx = db.transaction(IDB_STORE, "readwrite");
                tx.objectStore(IDB_STORE).put(arrayBuffer, key);
                tx.onerror = () => {
                    // переполнено — чистим кэш, чтобы не забивать память ТВ
                    disableIDB("ошибка записи (возможно, память ТВ заполнена) — кэш очищен");
                    purgeIDB();
                };
            } catch (e) { disableIDB("исключение при записи"); }
        });
    }

    function purgeIDB() {
        return new Promise((resolve) => {
            try {
                if (idbPromise) {
                    idbPromise.then((db) => { if (db) db.close(); }).catch(() => { });
                    idbPromise = null;
                }
                if ("indexedDB" in window) {
                    const req = indexedDB.deleteDatabase(IDB_NAME);
                    req.onsuccess = req.onerror = req.onblocked = () => resolve();
                } else {
                    resolve();
                }
            } catch (e) { resolve(); }
        });
    }

    // ==================== UI И ВИЗУАЛЬНЫЕ СТАТУСЫ ====================
    function triggerCornerHighlight() {
        isHighlighted = true;
        if (watermark) {
            watermark.style.opacity = "0.95";
            watermark.style.transform = "scale(1.12)";
            watermark.style.borderColor = "#ff6600";
        }
        if (highlightTimer) clearTimeout(highlightTimer);
        highlightTimer = setTimeout(() => {
            isHighlighted = false;
            if (watermark) {
                watermark.style.opacity = "0.30";
                watermark.style.transform = "scale(1.0)";
                watermark.style.borderColor = "rgba(255,102,0,0.35)";
            }
        }, 12000);
    }
    triggerCornerHighlight();

    function updateCornerBadge(driftMS) {
        if (!watermark) return;
        const ok = Math.abs(driftMS) <= 80;
        const dot = ok ? "🟢" : (Math.abs(driftMS) <= 250 ? "🟡" : "🔴");
        const ipLabel = myIP || location.hostname;
        const nameLabel = myName ? ` [${myName}]` : "";
        const driftLabel = `${driftMS > 0 ? "+" : ""}${driftMS} мс`;
        watermark.innerText = `${dot} ${ipLabel}${nameLabel} | ${driftLabel}`;
        if (!isHighlighted) {
            watermark.style.opacity = ok ? "0.25" : "0.75";
        }
    }

    function hideSplash() {
        if (splash && splash.style.opacity !== "0") {
            splash.style.opacity = "0";
            setTimeout(() => { splash.style.display = "none"; }, 400);
        }
    }

    function showSplash(msg) {
        if (splash) {
            splash.style.display = "flex";
            splash.style.opacity = "1";
            if (splashText && msg) splashText.innerText = msg;
        }
    }

    function setOfflineUI(isOffline) {
        if (offlineBadge) offlineBadge.style.display = isOffline ? "block" : "none";
    }

    // Одноразовый wakeLock (не в цикле, чтобы не вешать Hisense)
    if (!isHisense && "wakeLock" in navigator) {
        navigator.wakeLock.request("screen").catch(() => { });
    }

    // ==================== ИЗМЕРЕНИЕ ЗАДЕРЖКИ МАТРИЦЫ ====================
    if ("requestVideoFrameCallback" in HTMLVideoElement.prototype) {
        const sampleFrame = (now, meta) => {
            if (meta && typeof meta.expectedDisplayTime === "number" && typeof meta.presentationTime === "number") {
                const lag = meta.expectedDisplayTime - meta.presentationTime;
                if (lag >= 0 && lag <= 120) {
                    displayLagMs = displayLagMs * 0.92 + lag * 0.08;
                }
            }
            video.requestVideoFrameCallback(sampleFrame);
        };
        video.requestVideoFrameCallback(sampleFrame);
    }

    // ==================== ИНИЦИАЛИЗАЦИЯ ПЛЕЕРА ====================
    function makeCachedLoaderClass() {
        const BaseLoader = Hls.DefaultConfig.loader;
        return class CachedSegmentLoader extends BaseLoader {
            load(context, config, callbacks) {
                const isTs = /\.ts(\?|$)/i.test(context.url || "");
                if (!useIDB || !isTs || context.responseType !== "arraybuffer") {
                    return super.load(context, config, callbacks);
                }
                const cacheKey = `${contentVersion}|${context.url}`;
                const tStart = performance.now();
                idbGet(cacheKey).then((cachedBuf) => {
                    if (cachedBuf && cachedBuf.byteLength > 0) {
                        const tEnd = performance.now();
                        const stats = {
                            aborted: false,
                            loaded: cachedBuf.byteLength,
                            total: cachedBuf.byteLength,
                            retry: 0,
                            chunkCount: 1,
                            bwEstimate: 20000000,
                            trequest: tStart, tfirst: tEnd, tload: tEnd,
                            loading: { start: tStart, first: tEnd, end: tEnd },
                            parsing: { start: 0, end: 0 },
                            buffering: { start: 0, first: 0, end: 0 }
                        };
                        callbacks.onSuccess({ url: context.url, data: cachedBuf }, stats, context, null);
                    } else {
                        const wrapped = Object.assign({}, callbacks, {
                            onSuccess: (resp, stats, ctx, netDetails) => {
                                if (resp && resp.data instanceof ArrayBuffer) {
                                    idbPut(cacheKey, resp.data.slice(0));
                                }
                                callbacks.onSuccess(resp, stats, ctx, netDetails);
                            }
                        });
                        super.load(context, config, wrapped);
                    }
                }).catch(() => super.load(context, config, callbacks));
            }
        };
    }

    function initPlayer() {
        playerStarted = true;
        lastAdvanceAt = performance.now();
        const verParam = contentVersion ? `?v=${encodeURIComponent(contentVersion)}` : "";
        const masterUrl = `${channelBase}stream.m3u8${verParam}`;
        const canPlayNative = video.canPlayType("application/vnd.apple.mpegurl") !== "";

        video.muted = true;
        video.setAttribute("muted", "");
        video.setAttribute("playsinline", "");
        video.setAttribute("autoplay", "");

        // Для Hisense VIDAA пробуем нативный 720p поток (меньше нагрузка на RAM)
        if (isHisense && canPlayNative) {
            fetch(`${channelBase}v720.m3u8${verParam}`, { method: "HEAD" })
                .then((r) => { video.src = r.ok ? `${channelBase}v720.m3u8${verParam}` : masterUrl; video.play().catch(() => { }); })
                .catch(() => { video.src = masterUrl; video.play().catch(() => { }); });
        } else if (window.Hls && Hls.isSupported()) {
            if (hls) { try { hls.destroy(); } catch (e) { } }
            const cfg = {
                maxBufferLength: isWeakTV ? 15 : (syncMode === "free" ? 60 : 45),
                maxMaxBufferLength: isWeakTV ? 30 : (syncMode === "free" ? 120 : 90),
                backBufferLength: 8,
                maxBufferSize: isWeakTV ? 15 * 1024 * 1024 : 50 * 1024 * 1024,
                capLevelToPlayerSize: true,
                startFragPrefetch: true,
                enableWorker: false
            };
            if (useIDB && Hls.DefaultConfig && Hls.DefaultConfig.loader) {
                cfg.loader = makeCachedLoaderClass();
            }
            hls = new Hls(cfg);
            hls.loadSource(masterUrl);
            hls.attachMedia(video);

            hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
                if (prefer720 && data && data.levels && data.levels.length > 1) {
                    hls.autoLevelCapping = 0; // фиксируем 720p
                    hls.currentLevel = 0;
                }
                video.muted = true;
                video.play().catch(() => { });
            });

            hls.on(Hls.Events.ERROR, (_, data) => {
                if (data && data.fatal) {
                    freezesCount++;
                    report("HLS: " + data.type + " / " + data.details);
                    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                        setTimeout(() => { if (hls) hls.startLoad(); }, 2000);
                    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                        hls.recoverMediaError();
                    } else {
                        showSplash("Восстановление видеопотока...");
                        setTimeout(() => initPlayer(), 3000);
                    }
                }
            });
        } else {
            video.src = masterUrl;
            video.play().catch(() => { });
        }
    }

    // ==================== ЖУРНАЛ НА СЕРВЕР И САМОВОССТАНОВЛЕНИЕ ====================
    const reportQueue = [];
    let lastAdvanceAt = performance.now();
    let lastSeenVideoTime = -1;
    let lastHardRestartAt = 0;

    function report(text) {
        reportQueue.push(String(text).slice(0, 300));
        if (reportQueue.length > 20) reportQueue.shift();
        flushReports();
    }
    function flushReports() {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        while (reportQueue.length) {
            try { ws.send(JSON.stringify({ type: "log", msg: reportQueue.shift() })); } catch (e) { return; }
        }
    }

    video.addEventListener("playing", hideSplash);
    video.addEventListener("timeupdate", () => {
        if (video.currentTime > 0.1) hideSplash();
        if (video.currentTime !== lastSeenVideoTime) {
            lastSeenVideoTime = video.currentTime;
            lastAdvanceAt = performance.now();
        }
    });
    video.addEventListener("error", () => {
        report("ошибка видео: код " + (video.error ? video.error.code : "?"));
    });

    // Телевизор вернулся из заставки/сна (webOS ставит браузер на паузу) — оживляем плеер
    function onPageVisible(e) {
        if (document.hidden) return;
        if (e && e.type === "pageshow" && !e.persisted) return; // обычная первая загрузка страницы
        if (lastSeenVideoTime < 0) return;                      // видео ещё ни разу не шло — ждём загрузку
        report("страница снова на экране — проверяю видео");
        lastAdvanceAt = performance.now();
        if (!ws || ws.readyState === WebSocket.CLOSED) connectWS();
        video.play().catch(() => { });
        const t0 = video.currentTime;
        setTimeout(() => {
            if (video.currentTime === t0) {
                report("после возврата видео стоит — перезапуск плеера");
                lastHardRestartAt = performance.now();
                initPlayer();
            }
        }, 8000);
    }
    document.addEventListener("visibilitychange", onPageVisible);
    window.addEventListener("pageshow", onPageVisible);

    // Жёсткий сторож: видео стоит 30 с — перезапуск плеера, 2 минуты — перезагрузка страницы
    setInterval(() => {
        if (!playerStarted || document.hidden) return;
        const idle = performance.now() - lastAdvanceAt;
        const neverPlayed = lastSeenVideoTime < 0.05;
        const restartAfter = neverPlayed ? 90000 : 30000;
        const reloadAfter = neverPlayed ? 240000 : 120000;
        if (idle > reloadAfter) {
            report("видео стоит " + Math.round(idle / 1000) + " с — перезагружаю страницу");
            setTimeout(() => window.location.reload(), 500);
        } else if (idle > restartAfter && performance.now() - lastHardRestartAt > restartAfter) {
            if (neverPlayed && useIDB) disableIDB("видео не стартует — пробую без кэша");
            report("видео стоит " + Math.round(idle / 1000) + " с — перезапуск плеера");
            lastHardRestartAt = performance.now();
            initPlayer();
        }
    }, 5000);
    video.addEventListener("ended", () => {
        video.currentTime = 0;
        video.play().catch(() => { });
    });
    // Свободный режим: за ~0,15 с до конца сами прыгаем в начало, не дожидаясь остановки на «ended»
    video.addEventListener("timeupdate", () => {
        if (syncMode !== "free" || !video.duration || !isFinite(video.duration)) return;
        if (video.duration - video.currentTime < 0.15 && video.duration > 2) {
            video.currentTime = 0;
            video.play().catch(() => { });
        }
    });

    // ==================== ТОЧНАЯ СИНХРОНИЗАЦИЯ (v7.21) ====================
    function getExpectedTimeSec() {
        if (streamDurationSec <= 0) return 0;
        const leadTotalMs = manualOffsetMs + displayLagMs;

        if (syncMode === "classic" || !hasClock || streamEpochStartMs <= 0) {
            if (lastServerMsgPerfMs <= 0) return 0;
            const elapsed = (performance.now() - lastServerMsgPerfMs) / 1000.0;
            const halfRtt = (minRttMs < 1000 ? minRttMs / 2000.0 : 0.02);
            let t = (lastServerTargetSec + elapsed + halfRtt + leadTotalMs / 1000.0) % streamDurationSec;
            return t < 0 ? t + streamDurationSec : t;
        }

        const syncedServerNowMs = performance.now() + clockOffsetMs + leadTotalMs;
        let t = ((syncedServerNowMs - streamEpochStartMs) / 1000.0) % streamDurationSec;
        return t < 0 ? t + streamDurationSec : t;
    }

    function calcSignedDiffSec(expectedSec, currentSec) {
        let diff = expectedSec - currentSec;
        if (diff > streamDurationSec / 2) diff -= streamDurationSec;
        if (diff < -streamDurationSec / 2) diff += streamDurationSec;
        return diff;
    }

    function isNearStaticFrame(sec) {
        if (!stills || !stills.length) return true;
        for (let i = 0; i < stills.length; i++) {
            if (Math.abs(stills[i] - sec) <= 0.35) return true;
        }
        return false;
    }

    function hasUpcomingStaticFrame(sec) {
        if (!stills || !stills.length) return false;
        for (let i = 0; i < stills.length; i++) {
            let delta = stills[i] - sec;
            if (delta < 0) delta += streamDurationSec;
            if (delta > 0.05 && delta <= 1.5) return true;
        }
        return false;
    }

    function performSmartSeek(expectedSec) {
        const nowPerf = performance.now();
        if (nowPerf - lastSeekPerf < 1200) return;
        lastSeekPerf = nowPerf;
        jumpsCount++;
        sameDirCalmStreak = 0;
        rateAdjustActive = false;

        if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
        const target = (expectedSec + seekLeadSec) % streamDurationSec;
        const seekSentPerf = performance.now();

        const onSeeked = () => {
            video.removeEventListener("seeked", onSeeked);
            const postExp = getExpectedTimeSec();
            const postDiff = calcSignedDiffSec(postExp, video.currentTime);
            if (Math.abs(postDiff) < 0.5 && (performance.now() - seekSentPerf) < 1200) {
                seekLeadSec = Math.max(0.0, Math.min(0.35, seekLeadSec * 0.75 + (seekLeadSec + postDiff) * 0.25));
            }
        };
        video.addEventListener("seeked", onSeeked);
        video.currentTime = target < 0 ? target + streamDurationSec : target;
    }

    function noteRateStart(dir) {
        if (dir === lastRateDir) {
            sameDirCalmStreak++;
            if (sameDirCalmStreak >= 2) {
                // Ролик стабильно уходит в одну сторону — держим запас 12 мс навстречу
                driftLeadBiasMs = -dir * 12;
            }
        } else {
            lastRateDir = dir;
            sameDirCalmStreak = 1;
            driftLeadBiasMs = 0;
        }
    }

    function syncTick(forceJump) {
        if (video.readyState < 2 || streamDurationSec <= 0) return;
        if (document.hidden) return;
        if (video.paused) video.play().catch(() => { });

        // Свободный режим (канал «Мониторы»): ролик просто идёт по кругу, без подстройки и перемоток
        if (syncMode === "free") {
            if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
            totalSyncChecks++;
            goodSyncChecks++;
            updateCornerBadge(0);
            return;
        }

        const expected = getExpectedTimeSec();
        const diffSec = calcSignedDiffSec(expected, video.currentTime);
        const diffMs = diffSec * 1000.0;
        const absMs = Math.abs(diffMs);

        totalSyncChecks++;
        if (absMs <= 80) goodSyncChecks++;
        updateCornerBadge(Math.round(diffMs));

        if (syncMode === "classic") {
            if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
            if (forceJump || absMs > 180) performSmartSeek(expected);
            return;
        }

        // Повторная проверка поддержки playbackRate раз в 20 минут
        if (!rateSupported && performance.now() > rateRetryAt) {
            rateSupported = true;
        }

        // Большой рассинхрон -> прыжок (на статичном кадре, если он рядом)
        if (forceJump || absMs > 1500 || (!rateSupported && absMs > 250)) {
            performSmartSeek(expected);
            return;
        }
        if (absMs > 450) {
            if (isNearStaticFrame(video.currentTime) || !hasUpcomingStaticFrame(video.currentTime)) {
                performSmartSeek(expected);
            }
            return;
        }

        if (!rateSupported) return;

        // Гистерезис 30 мс на старт, 10 мс (или -12 мс с компенсацией дрейфа) на остановку
        const targetDiffMs = driftLeadBiasMs;
        const errToTarget = diffMs - targetDiffMs;

        if (!rateAdjustActive) {
            if (absMs > 30) {
                rateAdjustActive = true;
                rateAdjustDir = diffMs > 0 ? 1 : -1;
                rateCheckStartPerf = performance.now();
                rateCheckStartErr = absMs;
                noteRateStart(rateAdjustDir);
            }
        } else {
            // Останавливаем подстройку, когда пересекли целевую точку
            if ((rateAdjustDir > 0 && errToTarget <= 10) || (rateAdjustDir < 0 && errToTarget >= -10)) {
                rateAdjustActive = false;
                if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
                return;
            }
            // Проверка: работает ли вообще playbackRate на этом ТВ
            if (performance.now() - rateCheckStartPerf > 5000 && absMs >= rateCheckStartErr - 5) {
                rateSupported = false;
                rateRetryAt = performance.now() + 20 * 60 * 1000;
                rateAdjustActive = false;
                video.playbackRate = 1.0;
                return;
            }
        }

        if (rateAdjustActive) {
            // Плавная скорость ±1%..6%
            const mag = Math.max(0.01, Math.min(0.06, Math.abs(errToTarget) / 2500.0));
            const newRate = Number((1.0 + rateAdjustDir * mag).toFixed(3));
            if (video.playbackRate !== newRate) video.playbackRate = newRate;
        } else if (video.playbackRate !== 1.0) {
            video.playbackRate = 1.0;
        }
    }

    setInterval(() => syncTick(false), 300);

    // ==================== NTP-ПИНГИ И WEBSOCKET ====================
    function sendPingBurst() {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        for (let i = 0; i < 3; i++) {
            setTimeout(() => {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    const pNow = performance.now();
                    ws.send(JSON.stringify({
                        type: "ping",
                        client_ts: pNow,
                        est_server_ms: hasClock ? Math.round(pNow + clockOffsetMs) : 0
                    }));
                }
            }, i * 160);
        }
    }

    function recordPong(clientPerfTs, serverMs) {
        const nowPerf = performance.now();
        const rtt = nowPerf - clientPerfTs;
        if (rtt < 0 || rtt > 2000) return;

        const offset = (serverMs + rtt / 2.0) - nowPerf;
        pingSamples.push({ atPerf: nowPerf, rtt, offset });

        // Окно 5 минут
        const cutoff = nowPerf - 5 * 60 * 1000;
        pingSamples = pingSamples.filter((s) => s.atPerf >= cutoff);

        let best = pingSamples[0];
        for (let i = 1; i < pingSamples.length; i++) {
            if (pingSamples[i].rtt < best.rtt) best = pingSamples[i];
        }
        minRttMs = best.rtt;
        clockOffsetMs = best.offset;
        hasClock = true;
    }

    async function handleClearCache() {
        try { if (hls) hls.destroy(); } catch (e) { }
        try { localStorage.clear(); sessionStorage.clear(); } catch (e) { }
        await purgeIDB();
        try {
            if ("caches" in window) {
                const names = await caches.keys();
                await Promise.all(names.map((n) => caches.delete(n)));
            }
        } catch (e) { }
        try { await fetch("/clear-site-data", { cache: "no-store" }); } catch (e) { }
        try {
            if (window.AndroidKiosk && typeof window.AndroidKiosk.clearCache === "function") {
                window.AndroidKiosk.clearCache();
            }
        } catch (e) { }
        window.location.href = "/";
    }

    function connectWS() {
        ws = new WebSocket(`ws://${location.host}/ws?v=${PROTOCOL_VER}`);
        ws.onopen = () => {
            wsOnline = true;
            setOfflineUI(false);
            sendPingBurst();
        };
        ws.onmessage = (event) => {
            let msg;
            try { msg = JSON.parse(event.data); } catch (e) { return; }

            if (msg.tv_ip) myIP = msg.tv_ip;
            if (msg.tv_name !== undefined) myName = msg.tv_name;
            if (msg.manual_offset !== undefined) manualOffsetMs = msg.manual_offset;
            if (msg.sync_mode) syncMode = msg.sync_mode;

            if (msg.type === "reload") {
                window.location.reload();
                return;
            }
            if (msg.type === "clear_cache") {
                handleClearCache();
                return;
            }
            if (msg.type === "identify") {
                triggerCornerHighlight();
                return;
            }
            if (msg.type === "restart_zero" && syncMode === "free") {
                return; // в свободном режиме «Сброс в 00:00» не дёргает ролик
            }
            if (msg.type === "restart_zero") {
                streamEpochStartMs = msg.epoch_start_ms || (hasClock ? performance.now() + clockOffsetMs : Date.now());
                lastServerTargetSec = 0;
                lastServerMsgPerfMs = performance.now();
                video.playbackRate = 1.0;
                video.currentTime = 0;
                video.play().catch(() => { });
                return;
            }
            if (msg.type === "pong") {
                recordPong(msg.client_ts, msg.server_ms);
                return;
            }
            if (msg.type === "sync") {
                // Канал сменили в панели — берём ролик нового канала
                if (msg.base && msg.base !== channelBase) {
                    const switching = playerStarted;
                    channelBase = msg.base;
                    if (switching) {
                        report("смена канала на " + (msg.channel || msg.base));
                        if (msg.content_version) {
                            contentVersion = msg.content_version;
                            try { localStorage.setItem("dns_content_ver", contentVersion); } catch (e) { }
                        }
                        if (msg.duration > 0) streamDurationSec = msg.duration;
                        if (msg.epoch_start_ms > 0) streamEpochStartMs = msg.epoch_start_ms;
                        initPlayer();
                        return;
                    }
                }
                if (msg.duration > 0) streamDurationSec = msg.duration;
                if (msg.epoch_start_ms > 0) streamEpochStartMs = msg.epoch_start_ms;
                if (Array.isArray(msg.stills)) stills = msg.stills;
                if (msg.target !== undefined) {
                    lastServerTargetSec = msg.target;
                    lastServerMsgPerfMs = performance.now();
                }

                // Автоочистка IndexedDB при смене ролика на сервере
                if (msg.content_version && msg.content_version !== contentVersion) {
                    const hadOld = contentVersion !== "";
                    contentVersion = msg.content_version;
                    try { localStorage.setItem("dns_content_ver", contentVersion); } catch (e) { }
                    if (hadOld) {
                        purgeIDB().then(() => window.location.reload());
                        return;
                    }
                }

                if (!playerStarted) initPlayer();
                if (msg.force) syncTick(true);
            }
        };
        ws.onclose = () => {
            wsOnline = false;
            setOfflineUI(true);
            setTimeout(connectWS, 3000);
        };
        ws.onerror = () => {
            try { ws.close(); } catch (e) { }
        };
    }

    // Отправка статуса на сервер каждые 2 сек + контроль потери кадров
    setInterval(() => {
        let dropped = 0;
        if (typeof video.getVideoPlaybackQuality === "function") {
            dropped = video.getVideoPlaybackQuality().droppedVideoFrames || 0;
        }
        // Автопонижение с 1080p до 720p, если ТВ захлёбывается
        if (hls && hls.currentLevel > 0 && dropped > 40) {
            hls.autoLevelCapping = 0;
            hls.currentLevel = 0;
        }

        flushReports();
        if (ws && ws.readyState === WebSocket.OPEN && streamDurationSec > 0) {
            const diffMs = (syncMode !== "free" && video.readyState >= 2)
                ? Math.round(calcSignedDiffSec(getExpectedTimeSec(), video.currentTime) * 1000)
                : 0;
            const syncPct = totalSyncChecks > 0 ? Number(((goodSyncChecks / totalSyncChecks) * 100).toFixed(1)) : 100.0;
            ws.send(JSON.stringify({
                type: "status",
                drift_ms: diffMs,
                rate: video.playbackRate,
                state: Math.abs(diffMs) <= 80 ? "SYNCED" : "TUNE",
                sync_pct: syncPct,
                jumps: jumpsCount,
                freezes: freezesCount,
                dropped: dropped,
                video_time: Number((video.currentTime || 0).toFixed(2))
            }));
        }
    }, 2000);

    // Сторож остановки видео + периодический перемер пинга (раз в 10 сек)
    setInterval(() => {
        if (playerStarted && !document.hidden) {
            if (video.readyState >= 2 && video.currentTime === lastProgressTime) {
                stallStreak++;
                if (stallStreak >= 2) {
                    freezesCount++;
                    stallStreak = 0;
                    if (hls) {
                        hls.recoverMediaError();
                        video.play().catch(() => { });
                    } else {
                        initPlayer();
                    }
                }
            } else {
                stallStreak = 0;
                lastProgressTime = video.currentTime;
            }
        }
        if (wsOnline) sendPingBurst();
    }, 5000);

    // Если WS не успел ответить за 2 сек — всё равно запускаем видео
    setTimeout(() => { if (!playerStarted) initPlayer(); }, 2000);
    connectWS();
});