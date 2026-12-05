// Upper end of the session "Score" scale per dataset. CoAuthor uses a 1-10 LLM judge score;
// the HALIE datasets use the participant's own 1-5 rating (halie_dialogue: dialogue quality,
// halie_metaphor: satisfaction with the written metaphors).
export const scoreMaxOf = (dataset) => (dataset === "halie_dialogue" || dataset === "halie_metaphor" ? 5 : 10);
