// Use the same optical weight at 16px in the list and 18px in the collapsed rail.
const shapes = {
	chat: <>
		<path fill="currentColor" fillOpacity=".12" d="M4.3 1.75H9.4Q12 1.75 12 4.35V7Q12 9.6 9.4 9.6H5.8L2.5 11.95Q1.75 12.45 1.75 11.48V4.35Q1.75 1.75 4.3 1.75Z" />
		<path d="M6.5 12.15H10L13.55 14.45Q14.3 14.9 14.3 14V6.3" />
	</>,
	book: <>
		<path fill="currentColor" fillOpacity=".12" d="M8 13.5Q5.8 12 2.5 12.5Q1.5 12.7 1.5 11.65V3.3Q1.5 2.5 2.5 2.35Q5.9 1.95 8 3.5Z" />
		<path d="M8 13.5Q10.2 12 13.5 12.5Q14.5 12.7 14.5 11.65V3.3Q14.5 2.5 13.5 2.35Q10.1 1.95 8 3.5" />
	</>,
	board: <>
		<rect x="1.75" y="2.5" width="3" height="11" rx="1.5" fill="currentColor" fillOpacity=".12" />
		<rect x="6.5" y="2.5" width="3" height="6" rx="1.5" />
		<rect x="11.25" y="2.5" width="3" height="8.5" rx="1.5" fill="currentColor" fillOpacity=".12" />
	</>,
	search: <>
		<circle cx="6.85" cy="6.85" r="5.1" fill="currentColor" fillOpacity=".12" />
		<path d="m10.5 10.5 3.65 3.65" />
	</>,
};

export function NavigationIcon({ name, className, size = 16 }: { name: keyof typeof shapes; className?: string; size?: 16 | 18 }) {
	return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" className={className}
		fill="none" stroke="currentColor" strokeWidth={24 / size} strokeLinecap="round" strokeLinejoin="round">{shapes[name]}</svg>;
}
