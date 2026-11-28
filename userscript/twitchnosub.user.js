// ==UserScript==
// @name         TwitchNoSub
// @namespace    https://github.com/besuper/TwitchNoSub
// @version      1.2.1
// @description  Watch sub only VODs on Twitch
// @author       besuper
// @updateURL    https://raw.githubusercontent.com/besuper/TwitchNoSub/master/userscript/twitchnosub.user.js
// @downloadURL  https://raw.githubusercontent.com/besuper/TwitchNoSub/master/userscript/twitchnosub.user.js
// @icon         https://raw.githubusercontent.com/besuper/TwitchNoSub/master/assets/icons/icon.png
// @match        *://*.twitch.tv/*
// @run-at       document-end
// @inject-into  page
// @grant        none

// ==/UserScript==
(function () {
    'use strict';

    // From vaft script (https://github.com/pixeltris/TwitchAdSolutions/blob/master/vaft/vaft.user.js#L299)
    function getWasmWorkerJs(twitchBlobUrl) {
        var req = new XMLHttpRequest();
        req.open('GET', twitchBlobUrl, false);
        req.overrideMimeType("text/javascript");
        req.send();
        return req.responseText;
    }

    // Twitch's authenticated GQL batch can fail player-UI operations with a generic
    // "server error" (seekbar, chapters, muted segments, …) even though the same
    // persisted queries succeed without credentials. Replay only those failed
    // operations anonymously and splice the data back so the native seekbar mounts.
    const PLAYER_UI_OPS = new Set([
        "VideoPlayer_VODSeekbar",
        "VideoPlayer_VODSeekbarPreviewVideo",
        "VideoPlayer_MutedSegmentsAlertOverlay",
        "VideoPlayer_ChapterSelectButtonVideo",
        "VideoPlayerClipsButtonVODScope",
        "ContentClassificationContext",
    ]);

    const PLAYER_UI_FALLBACKS = {
        VideoPlayer_VODSeekbar: {
            hash: "c67d32eba8f1c93b02e7efa6a278be46009e390ed5195c02dd0621e4c7ca14ac",
            variables: vodId => ({ includePrivate: false, vodID: vodId }),
            query: vodId => `query { video(id: "${vodId}") { id lengthSeconds muteInfo { mutedSegmentConnection { nodes { duration offset } } } } }`,
        },
        VideoPlayer_VODSeekbarPreviewVideo: {
            hash: "07e99e4d56c5a7c67117a154777b0baf85a5ffefa393b213f4bc712ccaf85dd6",
            variables: vodId => ({ includePrivate: false, videoID: vodId }),
            query: vodId => `query { video(id: "${vodId}") { id seekPreviewsURL } }`,
        },
        VideoPlayer_MutedSegmentsAlertOverlay: {
            hash: "c36e7400657815f4704e6063d265dff766ed8fc1590361c6d71e4368805e0b49",
            variables: vodId => ({ vodID: vodId }),
            query: vodId => `query { video(id: "${vodId}") { id muteInfo { mutedSegmentConnection { nodes { duration offset } } } } }`,
        },
        VideoPlayer_ChapterSelectButtonVideo: {
            hash: "71835d5ef425e154bf282453a926d99b328cdc5e32f36d3a209d0f4778b41203",
            variables: vodId => ({ includePrivate: false, videoID: vodId }),
            query: vodId => `query { video(id: "${vodId}") { id lengthSeconds moments(momentRequestType: VIDEO, types: [GAME_CHANGE]) { edges { node { id durationMilliseconds positionMilliseconds type description } } } } }`,
        },
        ContentClassificationContext: {
            hash: "57bb6c1aca3631b2b3e74b1c3c8adbecbbcc3becb70ec52d7c5ef0f90d7c3b02",
            variables: vodId => ({ clipSlug: "", isStream: false, isClip: false, isVOD: true, vodID: vodId }),
            query: vodId => `query { video(id: "${vodId}") { id broadcastType game { id name } owner { id displayName } contentClassificationLabels { id localizedName } } }`,
        },
        VideoPlayerClipsButtonVODScope: {
            query: vodId => `query { video(id: "${vodId}") { id scope owner { id login displayName __typename } __typename } }`,
        },
    };

    function getGqlUrl(input) {
        return input instanceof Request ? input.url : String(input);
    }

    function getVodIdFromOp(op) {
        const variables = op?.variables || {};
        return variables.vodID || variables.videoID || variables.vodId || null;
    }

    function getVodIdFromPage() {
        const match = location.pathname.match(/\/videos\/(\d+)/);
        return match ? match[1] : null;
    }

    function collectFailedPlayerOps(entries) {
        return entries.filter(entry => (
            PLAYER_UI_OPS.has(entry?.extensions?.operationName) &&
            Array.isArray(entry.errors) &&
            entry.errors.length > 0
        ));
    }

    function isUsableGqlEntry(entry) {
        return Boolean(entry?.data && !entry.errors?.length);
    }

    async function postGqlAnonymously(url, clientId, body) {
        const response = await oldFetch(url, {
            method: "POST",
            credentials: "omit",
            headers: {
                "Client-Id": clientId,
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });

        const payload = await response.json();
        return Array.isArray(payload) ? payload : [payload];
    }

    function rememberRecovered(map, name, entry) {
        if (name && isUsableGqlEntry(entry)) {
            map.set(name, entry);
        }
    }

    async function recoverWithKnownHash(url, clientId, name, vodId) {
        const fallback = PLAYER_UI_FALLBACKS[name];

        if (!fallback?.hash || !vodId) {
            return null;
        }

        const [entry] = await postGqlAnonymously(url, clientId, [{
            operationName: name,
            variables: fallback.variables(vodId),
            extensions: {
                persistedQuery: {
                    version: 1,
                    sha256Hash: fallback.hash,
                },
            },
        }]);

        return isUsableGqlEntry(entry) ? entry : null;
    }

    async function recoverWithQuery(url, clientId, name, vodId) {
        const fallback = PLAYER_UI_FALLBACKS[name];

        if (!fallback?.query || !vodId) {
            return null;
        }

        const [entry] = await postGqlAnonymously(url, clientId, {
            query: fallback.query(vodId),
        });
        const video = entry?.data?.video;

        if (!video) {
            return null;
        }

        return {
            data: { video },
            extensions: { operationName: name },
        };
    }

    const oldFetch = window.fetch;

    window.fetch = async function (input, init) {
        const url = getGqlUrl(input);

        if (!url.includes("gql.twitch.tv/gql")) {
            return oldFetch(input, init);
        }

        const request = input instanceof Request ? input : new Request(input, init);
        const requestCopy = request.clone();
        const response = await oldFetch(request);

        let payload;
        try {
            payload = await response.clone().json();
        } catch (e) {
            return response;
        }

        const isArray = Array.isArray(payload);
        const entries = isArray ? payload : [payload];
        const failed = collectFailedPlayerOps(entries);

        if (!failed.length) {
            return response;
        }

        let originalOps;
        try {
            originalOps = JSON.parse(await requestCopy.text());
        } catch (e) {
            originalOps = [];
        }

        const opsList = Array.isArray(originalOps) ? originalOps : [originalOps];
        const failedNames = new Set(failed.map(entry => entry.extensions.operationName));
        const retryOps = opsList.filter(op => failedNames.has(op?.operationName));
        const clientId = request.headers.get("Client-Id") ||
            request.headers.get("Client-ID") ||
            "kimne78kx3ncx6brgo4mv6wki5h1ko";

        const recoveredByName = new Map();
        const vodId = retryOps.map(getVodIdFromOp).find(Boolean) || getVodIdFromPage();

        if (retryOps.length) {
            try {
                const retried = await postGqlAnonymously(url, clientId, retryOps);

                for (const entry of retried) {
                    rememberRecovered(recoveredByName, entry?.extensions?.operationName, entry);
                }
            } catch (e) {
                console.log("[TNS] Unable to replay failed player GraphQL operations", e);
            }
        }

        for (const name of failedNames) {
            if (recoveredByName.has(name)) {
                continue;
            }

            try {
                const fromHash = await recoverWithKnownHash(url, clientId, name, vodId);
                if (fromHash) {
                    rememberRecovered(recoveredByName, name, fromHash);
                    continue;
                }

                const fromQuery = await recoverWithQuery(url, clientId, name, vodId);
                rememberRecovered(recoveredByName, name, fromQuery);
            } catch (e) {
                console.log(`[TNS] Unable to recover ${name}`, e);
            }
        }

        if (!recoveredByName.size) {
            return response;
        }

        for (let i = 0; i < entries.length; i++) {
            const name = entries[i]?.extensions?.operationName;
            const recovered = name && recoveredByName.get(name);

            if (!recovered || !entries[i].errors) {
                continue;
            }

            entries[i] = {
                data: recovered.data,
                extensions: entries[i].extensions,
            };
        }

        console.log(`[TNS] Recovered ${recoveredByName.size} failed player GraphQL operation(s)`);

        const headers = new Headers(response.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");

        return new Response(JSON.stringify(isArray ? entries : entries[0]), {
            status: response.status,
            statusText: response.statusText,
            headers,
        });
    };

    const oldWorker = window.Worker;

    window.Worker = class Worker extends oldWorker {
        constructor(twitchBlobUrl) {
            var workerString = getWasmWorkerJs(`${twitchBlobUrl.replaceAll("'", "%27")}`);

            const blobUrl = URL.createObjectURL(new Blob([`
                importScripts(
                    'https://cdn.jsdelivr.net/gh/besuper/TwitchNoSub@master/src/patch_amazonworker.js',
                );
                ${workerString}
            `]));
            super(blobUrl);
        }
    }

    class RestrictionRemover {
        constructor() {
            this.observer = null;

            this.removeExistingRestrictions();
            this.createObserver();
        }

        removeExistingRestrictions() {
            document.querySelectorAll('.video-preview-card-restriction').forEach(element => {
                element.remove();
            });
        }

        createObserver() {
            this.observer = new MutationObserver((mutations) => {
                mutations.forEach(mutation => {
                    mutation.addedNodes.forEach(node => {
                        if (node.nodeType === Node.ELEMENT_NODE) {
                            this.processNode(node);
                        }
                    });
                });
            });

            this.observer.observe(document.body, {
                childList: true,
                subtree: true,
                attributes: false,
                characterData: false
            });
        }

        processNode(node) {
            if (node.classList && node.classList.contains('video-preview-card-restriction')) {
                node.remove();
                return;
            }

            node.querySelectorAll('.video-preview-card-restriction').forEach(restriction => {
                restriction.remove();
            });
        }
    }

    new RestrictionRemover();
})();