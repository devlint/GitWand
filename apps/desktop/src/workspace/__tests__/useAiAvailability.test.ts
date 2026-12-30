import { describe, expect, it } from "vitest";
import { computed, ref } from "vue";
import { useAiAvailability } from "../useAiAvailability";

describe("useAiAvailability", () => {
  it("follows the provider's answer when it comes after the start (the CLI detection)", () => {
    const detected = ref(false);
    const { available } = useAiAvailability(() => ({ isAvailable: computed(() => detected.value) }));
    expect(available.value).toBe(false);
    detected.value = true;
    expect(available.value).toBe(true);
  });

  it("reread takes a fresh provider (settings changed)", () => {
    let enabled = false;
    const { available, reread } = useAiAvailability(() => {
      const now = enabled;
      return { isAvailable: computed(() => now) };
    });
    expect(available.value).toBe(false);
    enabled = true;
    expect(available.value).toBe(false);
    reread();
    expect(available.value).toBe(true);
  });
});
