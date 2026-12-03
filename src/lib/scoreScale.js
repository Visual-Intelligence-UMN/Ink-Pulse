// Upper end of the session "Score" scale per dataset. CoAuthor / metaphor use a 1-10 judge score;
// halie_dialogue uses the participant's 1-5 "would you reuse this dialogue" rating.
export const scoreMaxOf = (dataset) => (dataset === "halie_dialogue" ? 5 : 10);
