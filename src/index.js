export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    return Response.json({
      ok: true,
      runtime: "workerd on Termux aarch64",
      path: url.pathname,
      ua: request.headers.get("user-agent") ?? null,
      now: new Date().toISOString(),
    });
  },
};
