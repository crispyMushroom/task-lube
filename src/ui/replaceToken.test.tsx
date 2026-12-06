// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ReplaceToken } from "./Settings";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = "";
});

const config = { mode: "github" as const, owner: "someone", repo: "data", branch: "main", path: "tasklube.json", token: "old" };
const wait = () => act(() => new Promise((r) => setTimeout(r, 20)));
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;

async function render(onSaved: () => void) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(async () => createRoot(root).render(<ReplaceToken config={config} onSaved={onSaved} />));
  await act(async () => button("Replace token").click());
  const input = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, " new ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => document.querySelector("form")!.requestSubmit());
  await wait();
}

describe("Replace token", () => {
  it("saves a working token and keeps the cache with unsaved changes", async () => {
    localStorage.setItem("logger.config", JSON.stringify(config));
    localStorage.setItem("logger.cache", JSON.stringify({ base: {}, sha: "x", pending: [{ type: "addTask" }] }));
    const fetch = vi.fn(async () => new Response(JSON.stringify({ content: btoa("{}"), sha: "abc", size: 2 }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const onSaved = vi.fn();
    await render(onSaved);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem("logger.config")!).token).toBe("new");
    expect(JSON.parse(localStorage.getItem("logger.cache")!).pending).toHaveLength(1);
    const headers = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer new");
  });

  it("keeps the old token when the new one is rejected", async () => {
    localStorage.setItem("logger.config", JSON.stringify(config));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 })));
    const onSaved = vi.fn();
    await render(onSaved);
    expect(onSaved).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("logger.config")!).token).toBe("old");
    expect(document.body.textContent).toContain("The token was rejected");
  });
});
