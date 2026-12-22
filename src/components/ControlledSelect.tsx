"use client";
import { useEffect, useRef, type ComponentProps } from "react";

/**
 * A <select> whose value lives in React state, for use inside ActionForm. After a save the form is reset, and a
 * browser resets a select to the option it was first drawn with (or simply the first one), while React still holds
 * the chosen value: the next save would silently send another choice. This puts the chosen value back.
 */
export function ControlledSelect({ value, ...props }: Omit<ComponentProps<"select">, "ref" | "value"> & { value: string }) {
  const ref = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    const form = ref.current?.form;
    const keep = () => queueMicrotask(() => { if (ref.current) ref.current.value = value; }); // after the reset itself
    form?.addEventListener("reset", keep);
    return () => form?.removeEventListener("reset", keep);
  }, [value]);
  return <select ref={ref} value={value} {...props} />;
}
