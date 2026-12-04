import { NextResponse } from "next/server";
import { env } from "cloudflare:workers";

async function readContextoJson<T>(filename: string): Promise<T> {
    const res = await (env as unknown as { ASSETS: { fetch: (req: Request) => Promise<Response> } }).ASSETS.fetch(
        new Request(`https://assets.local/data/contexto/${filename}`)
    );
    if (!res.ok) {
        throw new Error(`Failed to load ${filename}: ${res.status}`);
    }
    return res.json() as Promise<T>;
}

// CORS headers helper
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
};

// Hàm chuẩn hóa tiếng Việt: chuyển kiểu mới sang kiểu cũ (khóa -> khoá, hóa -> hoá)
// Chỉ áp dụng cho oa, oe, uy. KHÔNG áp dụng cho ui (túi, bụi đã đúng)
const normalizeVietnamese = (text: string): string => {
    return text
        // óa -> oá (hóa -> hoá, khóa -> khoá)
        .replaceAll(/óa/g, 'oá')
        .replaceAll(/òa/g, 'oà')
        .replaceAll(/ỏa/g, 'oả')
        .replaceAll(/õa/g, 'oã')
        .replaceAll(/ọa/g, 'oạ')
        // úy -> uý (thúy -> thuý)
        .replaceAll(/úy/g, 'uý')
        .replaceAll(/ùy/g, 'uỳ')
        .replaceAll(/ủy/g, 'uỷ')
        .replaceAll(/ũy/g, 'uỹ')
        .replaceAll(/ụy/g, 'uỵ')
        // i -> y cuối âm tiết (lí -> lý, mĩ -> mỹ, kĩ -> kỹ)
        .replaceAll(/í(?=\s|$)/g, 'ý')
        .replaceAll(/ì(?=\s|$)/g, 'ỳ')
        .replaceAll(/ỉ(?=\s|$)/g, 'ỷ')
        .replaceAll(/ĩ(?=\s|$)/g, 'ỹ')
        .replaceAll(/ị(?=\s|$)/g, 'ỵ');
};

// Hàm chuyển ngược: kiểu cũ sang kiểu mới (khoá -> khóa, hoá -> hóa)
const denormalizeVietnamese = (text: string): string => {
    return text
        // oá -> óa (hoá -> hóa, khoá -> khóa)
        .replaceAll(/oá/g, 'óa')
        .replaceAll(/oà/g, 'òa')
        .replaceAll(/oả/g, 'ỏa')
        .replaceAll(/oã/g, 'õa')
        .replaceAll(/oạ/g, 'ọa')
        // uý -> úy (thuý -> thúy)
        .replaceAll(/uý/g, 'úy')
        .replaceAll(/uỳ/g, 'ùy')
        .replaceAll(/uỷ/g, 'ủy')
        .replaceAll(/uỹ/g, 'ũy')
        .replaceAll(/uỵ/g, 'ụy')
        // y -> i cuối âm tiết (lý -> lí, mỹ -> mĩ, kỹ -> kĩ)
        .replaceAll(/ý(?=\s|$)/g, 'í')
        .replaceAll(/ỳ(?=\s|$)/g, 'ì')
        .replaceAll(/ỷ(?=\s|$)/g, 'ỉ')
        .replaceAll(/ỹ(?=\s|$)/g, 'ĩ')
        .replaceAll(/ỵ(?=\s|$)/g, 'ị');
};

// ✅ In-memory cache cho game data
// Lưu ý: Cache này chỉ tồn tại trong lifecycle của serverless container (warm state)
// Vercel giữ container warm ~5-15 phút, sau đó cache sẽ bị clear
let rankLoader: Record<number, { slug: string; createdAt: string }> | null = null;

// LRU cache với limit để tránh memory overflow trên Worker (128MB isolate)
const MAX_CACHED_GAMES = 4;
const gameDataCache = new Map<string, {
    rank_map: Record<string, number>;
    hints?: number[];
    lastAccessed: number; // Timestamp để implement LRU
}>();

async function getRankLoader() {
    if (!rankLoader) {
        rankLoader = await readContextoJson<Record<number, { slug: string; createdAt: string }>>('rankLoader.json');
    }
    return rankLoader;
}

// Cache game data với LRU eviction để tránh out of memory
async function getGameData(slug: string) {
    // Check cache
    const cached = gameDataCache.get(slug);
    if (cached) {
        // Update last accessed time
        cached.lastAccessed = Date.now();
        return cached;
    }

    // Cache miss - load from Workers Static Assets
    const gameData = await readContextoJson<{ rank_map: Record<string, number>; hints?: number[] }>(`${slug}.json`);

    // Evict oldest entry if cache is full (LRU)
    if (gameDataCache.size >= MAX_CACHED_GAMES) {
        let oldestSlug = '';
        let oldestTime = Infinity;

        for (const [key, value] of gameDataCache.entries()) {
            if (value.lastAccessed < oldestTime) {
                oldestTime = value.lastAccessed;
                oldestSlug = key;
            }
        }

        if (oldestSlug) {
            gameDataCache.delete(oldestSlug);
            console.log('[CACHE] Evicted:', oldestSlug, 'to make room for:', slug);
        }
    }

    // Add to cache with current timestamp
    gameDataCache.set(slug, {
        ...gameData,
        lastAccessed: Date.now()
    });

    console.log('[CACHE] Loaded:', slug, `(${gameDataCache.size}/${MAX_CACHED_GAMES} cached)`);

    return gameDataCache.get(slug)!;
}

// Handle OPTIONS preflight requests
export async function OPTIONS() {
    return NextResponse.json({}, {
        headers: corsHeaders
    });
}

export async function GET(req: Request) {
    const { searchParams } = new URL(req.url);
    const id = Number(searchParams.get("id"));
    const rawGuess = searchParams.get("guess")?.trim().toLowerCase();
    const guess = rawGuess ? normalizeVietnamese(rawGuess) : rawGuess;
    const getClosest = searchParams.get("closest") === "true";
    const getSecret = searchParams.get("secret") === "true";
    const getHint = searchParams.get("hint") === "true";
    const lowestRank = searchParams.get("lowestRank") ? Number(searchParams.get("lowestRank")) : null;

    if (!id) {
        return NextResponse.json({ error: "Thiếu id" }, {
            status: 400,
            headers: corsHeaders
        });
    }

    const rankLoaderData = await getRankLoader();
    const game = rankLoaderData![id];
    if (!game) {
        return NextResponse.json({ error: "Không tìm thấy game" }, {
            status: 404,
            headers: corsHeaders
        });
    }

    try {
        // ✅ Sử dụng in-memory cache thay vì đọc file mỗi lần
        const gameData = await getGameData(game.slug);
        const { rank_map } = gameData;

        // Nếu yêu cầu lấy từ bí mật
        if (getSecret) {

            // Tìm từ có rank = 1 (từ bí mật)
            const secretWord = Object.entries(rank_map).find(([, data]) => {
                const rank = data as number;
                return rank === 1;
            });

            if (secretWord) {
                console.log('[SECRET] Returning:', secretWord[0]);
                return NextResponse.json({
                    secretWord: secretWord[0]
                    // Bỏ gameId để giảm thông tin không cần thiết
                }, {
                    headers: {
                        ...corsHeaders,
                        // Cache secret word trong 1 năm (31536000 giây)
                        'Cache-Control': 'public, s-maxage=31536000, stale-while-revalidate=86400',
                        'CDN-Cache-Control': 'public, max-age=31536000',
                        'Vercel-CDN-Cache-Control': 'public, max-age=31536000',
                    }
                });
            } else {
                return NextResponse.json({ error: "Không tìm thấy từ bí mật" }, {
                    status: 404,
                    headers: corsHeaders
                });
            }
        }

        // Nếu yêu cầu hint
        if (getHint) {
            // Tìm từ bí mật để loại trừ khỏi hints
            const secretEntry = Object.entries(rank_map).find(([, data]) => {
                const rank = data as number;
                return rank === 1;
            });
            const secretWord = secretEntry ? secretEntry[0] : null;

            // Kiểm tra xem game có predefined hints không
            const predefinedHints = gameData.hints as number[] | undefined;

            // Nếu có predefined hints, ưu tiên sử dụng
            if (predefinedHints && Array.isArray(predefinedHints) && predefinedHints.length > 0) {
                // Kiểm tra điều kiện không cho hint khi quá gần
                if (lowestRank && lowestRank <= 2) {
                    return NextResponse.json({
                        error: "Bạn đã siêu gần rồi! Hãy tự tìm câu trả lời nhé! 🔥"
                    }, {
                        status: 400,
                        headers: corsHeaders
                    });
                }

                // Sắp xếp hints theo thứ tự giảm dần (từ to đến bé)
                const sortedHints = [...predefinedHints].sort((a, b) => b - a);

                // Tìm hint phù hợp từ danh sách predefined
                // Chọn hint lớn nhất mà nhỏ hơn lowestRank (hoặc hint lớn nhất nếu chưa đoán)
                const suitableHint = sortedHints.find(hintRank =>
                    !lowestRank || hintRank < lowestRank
                );

                if (suitableHint) {
                    // Tìm từ tương ứng với rank hint
                    const hintEntry = Object.entries(rank_map).find(([word, rank]) => {
                        const r = rank as number;
                        return r === suitableHint && word !== secretWord;
                    });

                    if (hintEntry) {
                        console.log('[HINT] Predefined:', { id, word: hintEntry[0], rank: suitableHint, lowestRank });
                        return NextResponse.json({
                            hint: hintEntry[0],
                            rank: suitableHint
                        }, {
                            headers: {
                                ...corsHeaders,
                                // Cache hint trong 1 năm (31536000 giây) vì hint predefined không thay đổi
                                'Cache-Control': 'public, s-maxage=31536000, stale-while-revalidate=86400',
                                'CDN-Cache-Control': 'public, max-age=31536000',
                                'Vercel-CDN-Cache-Control': 'public, max-age=31536000',
                            }
                        });
                    }
                }

                // Nếu không tìm thấy hint phù hợp trong danh sách predefined
                // hoặc hint không tồn tại trong rank_map
                // → Fallback sang phương pháp random cũ
            }

            // ============================================================
            // FALLBACK: Phương pháp random cũ (progressive hint logic)
            // ============================================================

            // Implement progressive hint logic - người dùng phải hint tuần tự
            // Hệ thống hint dần dần, không cho phép nhảy cấp quá nhanh
            let targetRankRange: [number, number];

            if (!lowestRank) {
                // Chưa đoán được từ nào có rank -> hint level 1 (xa nhất)
                targetRankRange = [1000, 2000];
            } else if (lowestRank > 1000) {
                // Đã có từ rank > 1000 -> hint level 2
                targetRankRange = [700, 1000];
            } else if (lowestRank > 700) {
                // Đã có từ rank > 700 -> hint level 3
                targetRankRange = [500, 700];
            } else if (lowestRank > 500) {
                // Đã có từ rank > 500 -> hint level 4
                targetRankRange = [350, 500];
            } else if (lowestRank > 350) {
                // Đã có từ rank > 350 -> hint level 5
                targetRankRange = [250, 350];
            } else if (lowestRank > 250) {
                // Đã có từ rank > 250 -> hint level 6
                targetRankRange = [180, 250];
            } else if (lowestRank > 180) {
                // Đã có từ rank > 180 -> hint level 7
                targetRankRange = [130, 180];
            } else if (lowestRank > 130) {
                // Đã có từ rank > 130 -> hint level 8
                targetRankRange = [90, 130];
            } else if (lowestRank > 90) {
                // Đã có từ rank > 90 -> hint level 9
                targetRankRange = [60, 90];
            } else if (lowestRank > 60) {
                // Đã có từ rank > 60 -> hint level 10
                targetRankRange = [40, 60];
            } else if (lowestRank > 40) {
                // Đã có từ rank > 40 -> hint level 11
                targetRankRange = [25, 40];
            } else if (lowestRank > 25) {
                // Đã có từ rank > 25 -> hint level 12
                targetRankRange = [15, 25];
            } else if (lowestRank > 15) {
                // Đã có từ rank > 15 -> hint level 13
                targetRankRange = [8, 15];
            } else if (lowestRank > 7) {
                // Đã có từ rank > 7 -> hint từ 3-7
                targetRankRange = [3, 7];
            } else if (lowestRank > 2) {
                // Đã có từ rank > 2 và <= 7 -> hint chính xác rank - 1
                const targetRank = lowestRank - 1;
                targetRankRange = [targetRank, targetRank];
            } else {
                // Đã rất gần (rank <= 2) -> không cho hint nữa
                return NextResponse.json({
                    error: "Bạn đã siêu gần rồi! Hãy tự tìm câu trả lời nhé! 🔥"
                }, {
                    status: 400,
                    headers: corsHeaders
                });
            }

            // Tìm các từ trong target rank range
            const candidateWords = Object.entries(rank_map)
                .map(([word, data]) => {
                    const rank = data as number;
                    return {
                        word,
                        rank: rank
                    };
                })
                .filter(item => {
                    // Loại trừ từ bí mật
                    if (item.word === secretWord) {
                        return false;
                    }
                    // Chọn từ trong target range (không cần so sánh với lowestRank nữa)
                    return item.rank >= targetRankRange[0] &&
                        item.rank <= targetRankRange[1];
                });

            // Nếu không có từ nào trong target range, tìm các từ gần target range
            if (candidateWords.length === 0) {
                const fallbackWords = Object.entries(rank_map)
                    .map(([word, data]) => {
                        const rank = data as number;
                        return {
                            word,
                            rank: rank
                        };
                    })
                    .filter(item => {
                        if (item.word === secretWord) {
                            return false;
                        }
                        // Fallback: tìm từ gần với target range
                        const targetMid = (targetRankRange[0] + targetRankRange[1]) / 2;
                        return item.rank >= targetMid && item.rank <= targetRankRange[1] * 1.5;
                    });

                if (fallbackWords.length === 0) {
                    return NextResponse.json({
                        error: "Không thể tìm thấy từ hint phù hợp cho level này"
                    }, {
                        status: 404,
                        headers: corsHeaders
                    });
                }

                // Chọn ngẫu nhiên từ fallback words
                const randomIndex = Math.floor(Math.random() * fallbackWords.length);
                const hintWord = fallbackWords[randomIndex];
                console.log('[HINT] Fallback random:', { id, word: hintWord.word, rank: hintWord.rank, range: targetRankRange, lowestRank });

                return NextResponse.json({
                    hint: hintWord.word,
                    rank: hintWord.rank
                    // Bỏ gameId để giảm thông tin không cần thiết
                }, {
                    headers: {
                        ...corsHeaders,
                        // Cache fallback hint ngắn hơn (1 giờ) vì là random
                        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=1800',
                        'CDN-Cache-Control': 'public, max-age=3600',
                        'Vercel-CDN-Cache-Control': 'public, max-age=3600',
                    }
                });
            }

            // Chọn ngẫu nhiên một từ từ candidate words
            const randomIndex = Math.floor(Math.random() * candidateWords.length);
            const hintWord = candidateWords[randomIndex];
            console.log('[HINT] Random candidate:', { id, word: hintWord.word, rank: hintWord.rank, range: targetRankRange, lowestRank });

            return NextResponse.json({
                hint: hintWord.word,
                rank: hintWord.rank
                // Bỏ gameId để giảm thông tin không cần thiết
            }, {
                headers: {
                    ...corsHeaders,
                    // Cache random hint ngắn hơn (1 giờ) vì là random
                    'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=1800',
                    'CDN-Cache-Control': 'public, max-age=3600',
                    'Vercel-CDN-Cache-Control': 'public, max-age=3600',
                }
            });
        }

        // Nếu yêu cầu danh sách 200 từ gần nhất
        if (getClosest) {
            // Kiểm tra bảo mật: yêu cầu guess phải đúng từ bí mật (rank 1)
            if (!guess) {
                return NextResponse.json({ error: "Thiếu từ xác thực" }, {
                    status: 400,
                    headers: corsHeaders
                });
            }

            const guessRank = rank_map[guess] as number | undefined;
            if (!guessRank || guessRank !== 1) {
                console.log('[CLOSEST] Unauthorized:', { guess, rank: guessRank });
                return NextResponse.json({ error: "Chưa đoán đúng từ bí mật" }, {
                    status: 403,
                    headers: corsHeaders
                });
            }

            // Chuyển đổi rank_map thành array và sắp xếp theo rank
            const sortedWords = Object.entries(rank_map)
                .map(([word, data]) => {
                    const rank = data as number; // Type assertion cho rank_map
                    return {
                        word,
                        rank: rank
                    };
                })
                .sort((a, b) => a.rank - b.rank)
                .slice(0, 200); // Lấy 200 từ đầu tiên (gần nhất)

            console.log('[CLOSEST] Authorized, returning:', sortedWords.length, 'words for', guess);

            return NextResponse.json({
                closestWords: sortedWords
                // Bỏ gameId để giảm thông tin không cần thiết
            }, {
                headers: {
                    ...corsHeaders,
                    // Cache 200 closest words trong 1 năm
                    'Cache-Control': 'public, s-maxage=31536000, stale-while-revalidate=86400',
                    'CDN-Cache-Control': 'public, max-age=31536000',
                    'Vercel-CDN-Cache-Control': 'public, max-age=31536000',
                }
            });
        }

        // Logic cho việc đoán từ - search cả 2 variant: original và normalized
        if (!rawGuess) {
            return NextResponse.json({ error: "Thiếu guess" }, {
                status: 400,
                headers: corsHeaders
            });
        }

        // Tìm rank cho cả 2 dạng dấu: oá (cũ) và óa (mới)
        const oldStyleGuess = normalizeVietnamese(rawGuess);    // khóa -> khoá  
        const newStyleGuess = denormalizeVietnamese(rawGuess);  // khoá -> khóa

        // Tìm rank cho cả 2 dạng (một trong 2 sẽ trùng với rawGuess)
        const oldStyleEntry = rank_map[oldStyleGuess];
        const newStyleEntry = oldStyleGuess !== newStyleGuess ? rank_map[newStyleGuess] : undefined;

        const oldStyleRank = oldStyleEntry ? (oldStyleEntry as number) : null;
        const newStyleRank = newStyleEntry ? (newStyleEntry as number) : null;

        // Nếu cả 2 đều không tìm thấy
        if (oldStyleRank === null && newStyleRank === null) {
            console.log('[GUESS] Not found:', { id, oldStyle: oldStyleGuess, newStyle: newStyleGuess });
            return NextResponse.json({ rank: null, score: null }, {
                status: 404,
                headers: corsHeaders
            });
        }

        // Chọn rank thấp hơn (tốt hơn)
        let rank: number;
        if (oldStyleRank !== null && newStyleRank !== null) {
            rank = Math.min(oldStyleRank, newStyleRank);
            console.log('[GUESS] Both found:', { id, oldStyle: `${oldStyleGuess}=${oldStyleRank}`, newStyle: `${newStyleGuess}=${newStyleRank}`, chosen: rank });
        } else if (oldStyleRank !== null) {
            rank = oldStyleRank;
            console.log('[GUESS] Old style found:', { id, word: oldStyleGuess, rank });
        } else {
            rank = newStyleRank!;
            console.log('[GUESS] New style found:', { id, word: newStyleGuess, rank });
        }

        return NextResponse.json({
            rank: rank
            // Chỉ trả về rank và score cần thiết cho gameplay
        }, {
            headers: {
                ...corsHeaders,
                // Cache guess result trong 1 năm vì rank không thay đổi
                'Cache-Control': 'public, s-maxage=31536000, stale-while-revalidate=86400',
                'CDN-Cache-Control': 'public, max-age=31536000',
                'Vercel-CDN-Cache-Control': 'public, max-age=31536000',
            }
        });
    } catch (err) {
        console.error("❌ [ERROR]", { id, guess, getClosest, getSecret, getHint, lowestRank, error: err });
        return NextResponse.json({ error: "Lỗi khi đọc dữ liệu game" }, {
            status: 500,
            headers: corsHeaders
        });
    }
}
