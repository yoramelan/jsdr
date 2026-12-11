export class PluginManager {
  #plugins = new Map();

  register(plugin) {
    if (!plugin || typeof plugin.id !== "string" || !plugin.id || typeof plugin.process !== "function") {
      throw new TypeError("Plugin requires a non-empty id and process() function");
    }
    if (this.#plugins.has(plugin.id)) throw new Error(`Plugin already registered: ${plugin.id}`);
    this.#plugins.set(plugin.id, { plugin, enabled: true, errors: 0 });
    return plugin.id;
  }

  setEnabled(id, enabled) {
    const entry = this.#plugins.get(id);
    if (!entry) throw new Error(`Unknown plugin: ${id}`);
    entry.enabled = Boolean(enabled);
  }

  unregister(id) {
    const entry = this.#plugins.get(id);
    if (!entry) return false;
    this.#plugins.delete(id);
    try { entry.plugin.destroy?.(); } catch { /* teardown must not block removal */ }
    return true;
  }

  list() {
    return [...this.#plugins.values()].map(({ plugin, enabled, errors }) => ({ id: plugin.id, enabled, errors }));
  }

  async run(data, context = {}) {
    const results = [];
    for (const { plugin, enabled, errors } of this.#plugins.values()) {
      if (!enabled) continue;
      try { results.push({ id: plugin.id, ok: true, result: await plugin.process(data, context) }); }
      catch (error) { results.push({ id: plugin.id, ok: false, error: String(error?.message ?? error) }); 
        const entry = this.#plugins.get(plugin.id); if (entry) entry.errors = errors + 1;
      }
    }
    return results;
  }
}
