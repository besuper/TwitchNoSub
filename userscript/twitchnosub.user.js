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

    function getGqlUrl(input) {
        return input instanceof Request ? input.url : String(input);
    }

    function getVodIdFromOp(op) {
        const variables = op?.variables || {};
        return variables.vodID || variables.videoID || variables.vodId || null;
    }

    function collectFailedPlayerOps(entries) {
        return entries.filter(entry => (
            PLAYER_UI_OPS.has(entry?.extensions?.operationName) &&
            Array.isArray(entry.errors) &&
            entry.errors.length > 0
        ));
    }

    async function retryPlayerOpsAnonymously(url, clientId, ops) {
        const response = await oldFetch(url, {
            method: "POST",
            credentials: "omit",
            headers: {
                "Client-Id": clientId,
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(ops),
        });

        const payload = await response.json();
        return Array.isArray(payload) ? payload : [payload];
    }

    async function fallbackSeekbarEntry(vodId, clientId) {
        const response = await oldFetch("https://gql.twitch.tv/gql", {
            method: "POST",
            credentials: "omit",
            headers: {
                "Client-Id": clientId,
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                query: `query { video(id: "${vodId}") { id lengthSeconds muteInfo { mutedSegmentConnection { nodes { duration offset } } } } }`,
            }),
        });

        const payload = await response.json();
        const video = payload?.data?.video;

        if (!video) {
            return null;
        }

        return {
            data: {
                video: {
                    id: video.id,
                    lengthSeconds: video.lengthSeconds,
                    muteInfo: {
                        mutedSegmentConnection: video.muteInfo?.mutedSegmentConnection ?? null,
                        __typename: "VideoMuteInfo",
                    },
                    __typename: "Video",
                },
            },
            extensions: {
                operationName: "VideoPlayer_VODSeekbar",
            },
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
            return response;
        }

        const opsList = Array.isArray(originalOps) ? originalOps : [originalOps];
        const failedNames = new Set(failed.map(entry => entry.extensions.operationName));
        const retryOps = opsList.filter(op => failedNames.has(op?.operationName));

        if (!retryOps.length) {
            return response;
        }

        const clientId = request.headers.get("Client-Id") ||
            request.headers.get("Client-ID") ||
            "kimne78kx3ncx6brgo4mv6wki5h1ko";

        const recoveredByName = new Map();

        try {
            const retried = await retryPlayerOpsAnonymously(url, clientId, retryOps);

            for (const entry of retried) {
                const name = entry?.extensions?.operationName;
                if (name && entry.data && !entry.errors) {
                    recoveredByName.set(name, entry);
                }
            }
        } catch (e) {
            console.log("[TNS] Unable to replay failed player GraphQL operations", e);
        }

        if (!recoveredByName.has("VideoPlayer_VODSeekbar") && failedNames.has("VideoPlayer_VODSeekbar")) {
            const seekOp = retryOps.find(op => op.operationName === "VideoPlayer_VODSeekbar");
            const vodId = getVodIdFromOp(seekOp);

            if (vodId) {
                try {
                    const fallback = await fallbackSeekbarEntry(vodId, clientId);
                    if (fallback) {
                        recoveredByName.set("VideoPlayer_VODSeekbar", fallback);
                    }
                } catch (e) {
                    console.log("[TNS] Unable to build seekbar fallback", e);
                }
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