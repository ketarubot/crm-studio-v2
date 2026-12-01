import { describe, expect, it } from "vitest";
import {
  CrawlRuleError,
  draftFromExtraction,
  isBlockedPath,
  isPrivateAddress,
  normalizeAspect,
  parseRobots,
  robotsAllows,
  robotsFromResponse,
  validateCrawlUrl,
  type ExtractedChunk,
} from "../src/crawl.js";

// 삼성닷컴 robots.txt 구조를 줄인 예(2026-11 확인본의 형태)
const SAMSUNG_LIKE = `
User-agent: *
Disallow:
Disallow: /*/search/
Disallow: /*/edm/
Disallow: *jsessionid=*

User-agent: Yandex
Disallow: /sec/
`;

describe("URL 검증(R-03)", () => {
  const hosts = ["www.samsung.com"];
  it("허용 도메인의 이벤트·제품 페이지는 통과하고 조각은 버린다", () => {
    expect(validateCrawlUrl("https://www.samsung.com/sec/event/galaxy-z-fold8/#top", hosts).toString()).toBe("https://www.samsung.com/sec/event/galaxy-z-fold8/");
    expect(validateCrawlUrl("https://www.samsung.com/sec/smartphones/galaxy-z-fold8/buy/", hosts).hostname).toBe("www.samsung.com");
  });
  it("http, 다른 도메인, 계정 정보, 다른 포트, 금지 경로는 막는다", () => {
    for (const u of [
      "http://www.samsung.com/sec/event/x/",
      "https://samsung.com.evil.test/sec/",
      "https://user:pw@www.samsung.com/sec/",
      "https://www.samsung.com:8443/sec/",
      "https://www.samsung.com/sec/search/?keyword=fold",
      "https://www.samsung.com/sec/edm/2026/",
      "https://www.samsung.com/sec/event/x/_jcr_content/root.model.json",
      "https://www.samsung.com/sec/event/x/;jsessionid=abc",
      "not a url",
    ]) {
      expect(() => validateCrawlUrl(u, hosts), u).toThrow(CrawlRuleError);
    }
  });
  it("금지 경로 패턴", () => {
    expect(isBlockedPath("/sec/search/searchresultB2c/abc")).toBe(true);
    expect(isBlockedPath("/sec/multistore/x")).toBe(true);
    expect(isBlockedPath("/sec/event/fold8/")).toBe(false);
  });
});

describe("robots.txt", () => {
  const robots = parseRobots(SAMSUNG_LIKE);
  it("* 그룹: 빈 Disallow는 허용, 나열한 경로만 막는다. Yandex 그룹은 적용하지 않는다", () => {
    expect(robotsAllows(robots, "/sec/event/fold8/")).toBe(true);
    expect(robotsAllows(robots, "/sec/search/")).toBe(false);
    expect(robotsAllows(robots, "/sec/edm/2026")).toBe(false);
    expect(robotsAllows(robots, "/sec/x;jsessionid=1")).toBe(false);
  });
  it("가장 긴 규칙이 이기고, 같으면 허용", () => {
    const r = parseRobots("User-agent: *\nDisallow: /a/\nAllow: /a/b/\nDisallow: /c$\nAllow: /d\nDisallow: /d");
    expect(robotsAllows(r, "/a/x")).toBe(false);
    expect(robotsAllows(r, "/a/b/x")).toBe(true);
    expect(robotsAllows(r, "/c")).toBe(false);
    expect(robotsAllows(r, "/c/d")).toBe(true);
    expect(robotsAllows(r, "/d")).toBe(true);
  });
  it("자기 토큰 그룹이 있으면 그것만 쓴다", () => {
    const r = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: CRMVariationStudioBot\nAllow: /");
    expect(robotsAllows(r, "/sec/")).toBe(true);
  });
  it("응답 상태: 4xx는 허용, 5xx·연결 실패는 모두 금지", () => {
    expect(robotsFromResponse(404, "")).toEqual({ groups: [] });
    expect(robotsFromResponse(503, "")).toBe("disallow_all");
    expect(robotsFromResponse(null, "")).toBe("disallow_all");
  });
});

describe("사설 주소(SSRF)", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.10", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "garbage"])("%s는 막는다", (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });
  it.each(["23.45.67.89", "2600:1406:3a00::173e:2e65"])("%s는 공용 주소", (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe("AI 출력 → POD 구조 초안", () => {
  const chunk: ExtractedChunk = {
    pods: [
      {
        sections: [0],
        label: "히어로",
        type: "hero",
        role_tags: ["신제품"],
        email_unsupported: false,
        image_slots: [{ aspect_ratio: "16:9", purpose: "scene" }],
        copy_slots: [
          { role: "headline", source_text: "새로운 폴드" },
          { role: "body", source_text: "더 얇아졌습니다" },
          { role: "body", source_text: "더 가벼워졌습니다" },
        ],
        repeat: null,
        product_names: ["Galaxy Z Fold8"],
      },
      {
        sections: [1],
        label: "혜택 카드",
        type: "benefit_cards",
        role_tags: [],
        email_unsupported: false,
        image_slots: [],
        copy_slots: [{ role: "headline", source_text: "구매 혜택" }],
        repeat: {
          count: 3,
          item: { image_slots: [{ aspect_ratio: "1400x1000", purpose: "graphic" }], copy_slots: [{ role: "headline" }, { role: "body" }] },
          item_texts: [["혜택1", "설명1"], ["혜택2", "설명2"], ["혜택3"]],
        },
        product_names: [],
      },
      { sections: [2], label: "시뮬레이터", type: "custom", role_tags: [], email_unsupported: true, image_slots: [], copy_slots: [], repeat: null, product_names: [] },
    ],
    products: [{ name: "Galaxy  Z Fold8", category: "foldable_phone", image_ids: ["s0i1"] }],
  };

  it("id를 순서대로 붙이고, 반복 카드 원문을 펼치고, 빈 구역은 뺀다", () => {
    const d = draftFromExtraction([chunk]);
    expect(d.pods.map((p) => p.id)).toEqual(["pod_1", "pod_2"]);
    expect(d.pods[0]!.copy_slots.map((s) => s.id)).toEqual(["headline", "body", "body_2"]);
    expect(d.pods[0]!.products).toEqual(["p1"]);
    expect(d.products).toEqual([{ key: "p1", name: "Galaxy Z Fold8", category: "foldable_phone" }]);
    expect(d.productImages.p1).toEqual(["s0i1"]);
    const rep = d.pods[1]!.repeat!;
    expect(rep.count).toBe(3);
    expect(rep.item.image_slots[0]!.aspect_ratio).toBe("4:3");
    expect(rep.item_sources![2]).toEqual({ card_headline: "혜택3", card_body: "" });
    expect(d.notes.join(" ")).toContain("1개를 뺐습니다");
  });

  it("구역이 하나도 없으면 실패", () => {
    expect(() => draftFromExtraction([{ pods: [], products: [] }])).toThrow(CrawlRuleError);
  });

  it("비율 정규화", () => {
    expect(normalizeAspect("16:9")).toBe("16:9");
    expect(normalizeAspect("1920x1080")).toBe("16:9");
    expect(normalizeAspect("abc")).toBe("1:1");
  });
});

describe("섹션 요약", () => {
  it("PC·모바일 중복 문구와 장식 아이콘을 뺀다", async () => {
    const { summarizeSection } = await import("../src/crawl.js");
    const s = summarizeSection({
      index: 0,
      top: 0,
      height: 500,
      texts: [
        { tag: "h2", text: "갤럭시  스마트폰", size: 40, bold: true, hidden: false },
        { tag: "h2", text: "갤럭시 스마트폰", size: 30, bold: true, hidden: true },
        { tag: "p", text: "탭 안 숨은 문구", size: 16, bold: false, hidden: true },
        { tag: "p", text: "탭 안 숨은 문구", size: 16, bold: false, hidden: true },
      ],
      images: [
        { id: "s0i0", src: "https://images.samsung.com/a.png", alt: "", width: 20, height: 20, naturalWidth: 40, naturalHeight: 40, hidden: false },
        { id: "s0i1", src: "https://images.samsung.com/b.png", alt: "제품", width: 400, height: 300, naturalWidth: 800, naturalHeight: 600, hidden: false },
      ],
      videos: [{ width: 1280, height: 569, hidden: false }],
      interactive: [],
      carousels: 1,
    });
    expect(s.videos).toEqual([{ width: 1280, height: 569, hidden: false }]);
    expect(s.texts.map((t) => [t.text, t.hidden])).toEqual([
      ["갤럭시 스마트폰", false],
      ["탭 안 숨은 문구", true],
    ]);
    expect(s.images.map((i) => i.id)).toEqual(["s0i1"]);
  });
});
