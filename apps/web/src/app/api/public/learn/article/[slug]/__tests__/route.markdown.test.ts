import { beforeEach, describe, expect, it, vi } from "vitest";

const mockArticleSingle = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(async () => ({
    from: (table: string) => {
      if (table === "learning_articles") {
        return {
          select: () => ({
            eq: (col: string) => {
              if (col === "slug") {
                return {
                  eq: () => ({
                    eq: () => ({
                      single: mockArticleSingle,
                    }),
                  }),
                };
              }
              return {
                eq: () => ({
                  eq: () => ({
                    neq: () => ({
                      order: () => ({
                        limit: async () => ({ data: [] }),
                      }),
                    }),
                  }),
                }),
              };
            },
          }),
        };
      }
      if (table === "learning_categories") {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({ data: null }),
            }),
          }),
        };
      }
      if (table === "learning_article_stats") {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: { view_count: 0, helpful_yes_count: 0, helpful_no_count: 0 },
              }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ single: async () => ({ data: null }) }) }) };
    },
  })),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: null }),
        }),
      }),
      upsert: async () => ({}),
    }),
  }),
}));

describe("GET /api/public/learn/article/[slug]", () => {
  beforeEach(() => {
    vi.resetModules();
    mockArticleSingle.mockResolvedValue({
      data: {
        id: "art-1",
        category_id: "cat-1",
        title: "T",
        slug: "t",
        body: "# Hello\n\n**bold**",
        content_format: "markdown",
        published_at: "2025-01-01",
      },
      error: null,
    });
  });

  it("leaves markdown body unchanged", async () => {
    const { GET } = await import("../route");
    const res = await GET(new Request("http://localhost/api/public/learn/article/t?track=0"), {
      params: Promise.resolve({ slug: "t" }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.body).toBe("# Hello\n\n**bold**");
  });
});