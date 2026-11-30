import { describe, expect, it } from "vitest";
import { emailCss, freePodDocument, renderEmail, safeUrl, type EmailModel } from "../src/index.js";

const model = (over: Partial<EmailModel> = {}): EmailModel => ({
  lang: "ko-KR",
  subject: "폴드8 <혜택> & 안내",
  pods: [
    { id: "pod_hero", mode: "grid", layout: "overlay", overlay: { v: "bottom", h: "left", scrim: true, mobile_stack: true }, copy: [{ slot_key: "pod_hero/0/headline", role: "headline", text: "펼치면\n더 큰 화면" }, { slot_key: "pod_hero/0/cta", role: "cta", text: "혜택 보기" }], images: [{ slot_key: "pod_hero/0/main", src: "images/a.jpg", alt: "", width: 800, height: 600 }], link: "https://example.com/event" },
    { id: "pod_cam", mode: "grid", layout: "image_left", copy: [{ slot_key: "pod_cam/0/body", role: "body", text: "<script>alert(1)</script>" }], images: [{ slot_key: "pod_cam/0/main", src: "images/b.jpg", alt: "카메라", width: 400, height: 300 }], link: "javascript:alert(1)" },
    { id: "pod_free", mode: "free", layout: "image_top", copy: [], images: [], free: { src: "images/f.png", width: 1200, height: 800, alt: "자유 배치 POD" } },
  ],
  ...over,
});

describe("이메일 HTML(F-30)", () => {
  it("lang·title, 600px 테이블, 스크립트 없음, 모든 텍스트 이스케이프", () => {
    const html = renderEmail(model());
    expect(html).toContain('<html lang="ko-KR"');
    expect(html).toContain("<title>폴드8 &lt;혜택&gt; &amp; 안내</title>");
    expect(html).toContain('width="600"');
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("펼치면<br>더 큰 화면");
  });
  it("같은 입력이면 같은 바이트(승인 해시 재비교용)", () => {
    expect(renderEmail(model())).toBe(renderEmail(model()));
  });
  it("오버레이: 배경 이미지 + Outlook VML + 이미지 없을 때 배경색 + 모바일 아래로 내리기", () => {
    const html = renderEmail(model());
    expect(html).toContain('background="images/a.jpg"');
    expect(html).toContain("v:fill");
    expect(html).toContain('bgcolor="#2a3140"');
    expect(html).toContain('class="m-only"');
  });
  it("자유 배치 POD는 렌더링한 이미지 + alt, javascript: 링크는 버림", () => {
    const html = renderEmail(model());
    expect(html).toContain('src="images/f.png"');
    expect(html).toContain('alt="자유 배치 POD"');
    expect(html).not.toContain("javascript:");
    expect(safeUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
  });
  it("미리보기는 data-* 편집 표시와 lazy 로딩, 모바일 규칙을 .m375 범위로(A4). 내보내기는 @media", () => {
    const preview = renderEmail(model(), { target: "preview" });
    expect(preview).toContain('data-pod="pod_hero"');
    expect(preview).toContain('loading="lazy"');
    expect(emailCss("preview")).toContain(".m375 .stack{");
    expect(emailCss("preview")).not.toContain("@media");
    const exported = renderEmail(model());
    expect(exported).not.toContain("data-pod");
    expect(exported).not.toContain('loading="lazy"');
    expect(emailCss("export")).toContain("@media only screen and (max-width:620px)");
  });
  it("자유 배치 마크업: 레이어를 z 순서로 절대 위치에, 텍스트는 이스케이프", () => {
    const doc = freePodDocument({
      height: 300,
      background: "#ffffff",
      layers: [
        { id: "l_t", kind: "text", slot_key: "a", x: 10, y: 20, w: 200, h: 50, z: 5, style: { font_size: 20 } },
        { id: "l_i", kind: "image", slot_key: "b", x: 0, y: 0, w: 600, h: 300, z: 0 },
      ],
      texts: { a: "<b>제목</b>" },
      images: { b: { src: "data:image/png;base64,AAA" } },
    });
    expect(doc.indexOf("l_i")).toBeLessThan(doc.indexOf("l_t"));
    expect(doc).toContain("&lt;b&gt;제목&lt;/b&gt;");
    expect(doc).toContain("left:10px;top:20px;width:200px;height:50px");
  });
});
