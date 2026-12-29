/** Frame marks of the investigate scene (beats of 37.5 frames), shared by picture and sound. */
export const HEAD_OUT = 112;
export const SEARCH = 150;
export const READ = 262;
export const DOCK = 278;
export const REFS = 375;
export const DIAG = 412;
export const TEST = 450;
export const PANEL = 464;
export const OUTPUT = [496, 525, 544] as const;
export const DIVE = 580;
export const IGNITE = 637;
export const NOTE = 646;
export const ATTEMPTS = [668, 700] as const;

/** When the scan sweep lights each match plane, in order: charge, gateway, test. */
export const HITS = [172, 188, 204] as const;
