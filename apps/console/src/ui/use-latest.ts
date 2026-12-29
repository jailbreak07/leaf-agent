import { useRef } from "react";

/** Keep stable callbacks in sync with the current render, including before effects run. */
export function useLatest<T>(value: T) {
	const ref = useRef(value);
	ref.current = value;
	return ref;
}
