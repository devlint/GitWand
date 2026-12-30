/**
 * Whether an AI provider can be used (release notes need one), as a live
 * value. `useAIProvider().isAvailable` follows the Claude CLI detection,
 * which answers after the start, but not the settings (read from storage):
 * `reread()` takes a fresh provider once they may have changed.
 */
import { computed, shallowRef, type ComputedRef, type Ref } from "vue";
import { useAIProvider } from "../composables/useAIProvider";

type Provider = { isAvailable: Readonly<Ref<boolean>> };

export function useAiAvailability(make: () => Provider = useAIProvider): {
  available: ComputedRef<boolean>;
  reread(): void;
} {
  const ai = shallowRef<Provider>(make());
  return {
    available: computed(() => ai.value.isAvailable.value),
    reread() {
      ai.value = make();
    },
  };
}
