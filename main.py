import json
import ollama
from uuid import uuid4
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from pydantic import BaseModel


app = FastAPI()
@app.get("/cors-test")
def cors_test():
    return {
        "cors": "middleware test",
        "status": "working"
    }

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],          # Chrome extensions use chrome-extension:// origins
    allow_credentials=False,      # credentials=False is required with allow_origins=["*"]
    allow_methods=["*"],
    allow_headers=["*"],
)
sessions = {}

# -----------------------------
# Request model
# -----------------------------

class TranscriptRequest(BaseModel):
    transcript: str

class ClarificationRequest(BaseModel):
    question: str
    answer: str

class RefinementRequest(BaseModel):
    original_requirement: str
    question: str
    answer: str

class TranscriptSessionRequest(BaseModel):
    meeting_id: str
    transcript: str
    speaker: str = "mic"  # "mic" or "client"

class LiveChunkRequest(BaseModel):
    meeting_id: str
    chunk: str

class MeetingClarificationRequest(BaseModel):
    ambiguity_index: int
    answer: str

class MeetingRefinementRequest(BaseModel):
    clarification_index: int

class RequirementEvaluationRequest(BaseModel):
    requirement: str
# -----------------------------
# Home
# -----------------------------
def evaluate_requirement_for_meeting(
    requirement,
    meeting_id,
    mode
):

    statement = requirement["statement"]

    prompt = f"""
You are an expert Requirements Engineering evaluator.

Evaluate this requirement:

{statement}

Score it from 1 to 5 on exactly these dimensions:

1. Completeness
2. Clarity
3. Unambiguity
4. Testability
5. Measurability
6. Consistency

Scoring:

1 = Very Poor
2 = Poor
3 = Moderate
4 = Good
5 = Excellent

Be strict.

A requirement should not receive a high
measurability score if it contains vague terms
without measurable criteria.

A requirement should not receive a high
testability score if there is no objective way
to determine whether the requirement has been met.

Return ONLY valid JSON.

Use exactly:

{{
    "completeness": 1,
    "clarity": 1,
    "unambiguity": 1,
    "testability": 1,
    "measurability": 1,
    "consistency": 1
}}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": prompt
            }
        ],
    )

    ai_response = response["message"]["content"]

    try:
        scores = json.loads(ai_response)

    except json.JSONDecodeError:

        return {
            "error": "AI returned invalid JSON",
            "raw_response": ai_response
        }

    score_values = [
        scores["completeness"],
        scores["clarity"],
        scores["unambiguity"],
        scores["testability"],
        scores["measurability"],
        scores["consistency"]
    ]

    overall_score = round(
        sum(score_values) / len(score_values),
        2
    )

    return {
        "requirement_id": requirement["id"],
        "statement": statement,
        "mode": mode,
        "scores": scores,
        "overall_score": overall_score
    }
@app.get("/")
def home():
    return {
        "message": "AI Requirement Assistant is running!"
    }


# -----------------------------
# Test Ollama
# -----------------------------

@app.get("/test-ai")
def test_ai():

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": "Say hello in one short sentence."
            }
        ],
    )

    return {
        "response": response["message"]["content"]
    }


# -----------------------------
# Analyze transcript
# -----------------------------

@app.post("/analyze")
def analyze_transcript(request: TranscriptRequest):

    prompt = f"""
You are an expert Requirements Engineering assistant.

Analyze the following meeting transcript.

Your job is to identify statements that are:

1. Vague
2. Ambiguous
3. Incomplete
4. Not measurable
5. Not testable
6. Missing important details

For every issue you identify, provide:

- phrase: the exact phrase from the transcript
- reason: why the phrase is problematic
- missing_information: what information is missing
- severity: low, medium, or high
- question: one useful clarification question

Important rules:

- Do not invent stakeholder answers.
- Do not assume missing information.
- Only identify genuine ambiguity or incompleteness.
- If the transcript is already clear, return an empty ambiguities list.
- Return ONLY valid JSON.
- Do not use markdown.
- Do not include ```json or ```.

Use exactly this JSON structure:

{{
    "ambiguities": [
        {{
            "phrase": "string",
            "reason": "string",
            "missing_information": "string",
            "severity": "low | medium | high",
            "question": "string"
        }}
    ]
}}

Meeting transcript:

{request.transcript}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": prompt
            }
        ],
    )

    ai_response = response["message"]["content"]

    # Convert AI response from text into Python JSON
    try:
        result = json.loads(ai_response)

    except json.JSONDecodeError:

        return {
            "error": "AI returned invalid JSON",
            "raw_response": ai_response
        }

    return result

@app.post("/clarification")
def submit_clarification(request: ClarificationRequest):

    return {
        "question": request.question,
        "answer": request.answer,
        "status": "answered"
    }

@app.post("/refine")
def refine_requirement(request: RefinementRequest):

    prompt = f"""
You are an expert Requirements Engineering assistant.

Your task is to refine an unclear requirement using
the stakeholder's clarification answer.

Original requirement:
{request.original_requirement}

Clarification question:
{request.question}

Stakeholder answer:
{request.answer}

Create a precise, clear, measurable and testable requirement.

Also classify it as:

- Functional Requirement
OR
- Non-Functional Requirement

If it is a Non-Functional Requirement, provide a category
such as:

- Performance
- Accuracy
- Security
- Reliability
- Fairness
- Explainability
- Usability

Important rules:

- Do not invent information.
- Use only information provided in the original requirement
  and stakeholder answer.
- Do not add numerical values unless the stakeholder provided them.
- Return ONLY valid JSON.
- Do not use markdown.

Return exactly:

{{
    "requirement": "string",
    "type": "Functional Requirement | Non-Functional Requirement",
    "category": "string"
}}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": prompt
            }
        ],
    )

    ai_response = response["message"]["content"]

    try:
        result = json.loads(ai_response)

    except json.JSONDecodeError:

        return {
            "error": "AI returned invalid JSON",
            "raw_response": ai_response
        }

    return result

@app.post("/extract-requirements")
def extract_requirements(request: TranscriptRequest):

    prompt = f"""
You are an expert Requirements Engineering analyst.

Analyze the following stakeholder meeting transcript.

Extract all requirements that are explicitly stated or
clearly implied by the discussion.

Separate them into:

1. Functional Requirements
2. Non-Functional Requirements

Functional Requirements describe what the system should do.

Non-Functional Requirements describe qualities,
constraints, performance expectations, fairness,
security, reliability, explainability, accuracy,
usability, or similar properties.

For every requirement provide:

- id
- statement
- category
- source

For Functional Requirements:
category should describe the functionality.

For Non-Functional Requirements:
category must be one of the following where appropriate:

- Performance
- Accuracy
- Fairness
- Explainability
- Security
- Reliability
- Usability

Important rules:

- Do not invent requirements.
- Do not invent stakeholder information.
- Preserve the meaning of the stakeholder's statements.
- If a requirement is vague, preserve it but mark it as needing clarification.
- Do not convert a vague requirement into a specific numerical requirement unless the transcript provides that number.
- Return ONLY valid JSON.
- Do not use markdown.
- Do not include ```json.

Use exactly this structure:

{{
    "functional_requirements": [
        {{
            "id": "FR-01",
            "statement": "string",
            "category": "string",
            "source": "string",
            "needs_clarification": true
        }}
    ],
    "non_functional_requirements": [
        {{
            "id": "NFR-01",
            "statement": "string",
            "category": "Performance | Accuracy | Fairness | Explainability | Security | Reliability | Usability",
            "source": "string",
            "needs_clarification": true
        }}
    ]
}}

Meeting transcript:

{request.transcript}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": prompt
            }
        ],
    )

    ai_response = response["message"]["content"]

    try:
        result = json.loads(ai_response)

    except json.JSONDecodeError:

        return {
            "error": "AI returned invalid JSON",
            "raw_response": ai_response
        }

    return 

@app.post("/meetings")
def create_meeting():

    meeting_id = str(uuid4())

    sessions[meeting_id] = {
    "transcript": "",
    "ambiguities": [],
    "clarifications": [],
    "requirements": [],
    "baseline_requirements": [],
    "dual_transcript": [],        # list of {speaker, text, timestamp}
    "live_analyzed_phrases": [], # dedup set for live analysis
    "evaluations": {
        "baseline": [],
        "refined": []
    }
    }

    return {
        "meeting_id": meeting_id,
        "message": "Meeting session created"
    }

@app.post("/meetings/transcript")
def add_transcript(request: TranscriptSessionRequest):

    if request.meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    sessions[request.meeting_id]["transcript"] = request.transcript

    # Store the chunk in dual_transcript with speaker label
    from datetime import datetime, timezone
    sessions[request.meeting_id]["dual_transcript"].append({
        "speaker": request.speaker,
        "text": request.transcript.split("\n")[-1].strip() if "\n" in request.transcript else request.transcript.strip(),
        "timestamp": datetime.now(timezone.utc).isoformat()
    })

    return {
        "meeting_id": request.meeting_id,
        "message": "Transcript saved"
    }

@app.get("/meetings/{meeting_id}")
def get_meeting(meeting_id: str):

    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    return sessions[meeting_id]

@app.post("/meetings/{meeting_id}/live-analyze")
def live_analyze_chunk(meeting_id: str, request: LiveChunkRequest):
    """
    Analyze a small chunk of live transcript for ambiguities.
    Only returns genuinely NEW ambiguities not already detected.
    """
    if meeting_id not in sessions:
        return {"error": "Meeting session not found"}

    chunk = request.chunk.strip()
    if not chunk:
        return {"new_ambiguities": []}

    already_seen = sessions[meeting_id].get("live_analyzed_phrases", [])

    prompt = f"""
You are an expert Requirements Engineering assistant.

Analyze the following short transcript excerpt for ambiguities.

Identify statements that are vague, ambiguous, incomplete,
not measurable, or missing important details.

ONLY flag genuine problems — do NOT flag every sentence.
If the excerpt is clear, return an empty list.

For each issue provide:
- phrase: the exact phrase from the text
- reason: why it is problematic
- missing_information: what is missing
- severity: low, medium, or high
- question: one clarification question

Important:
- Return ONLY valid JSON.
- Do not use markdown.
- Do not include ```json.

Use exactly:

{{
    "ambiguities": [
        {{
            "phrase": "string",
            "reason": "string",
            "missing_information": "string",
            "severity": "low | medium | high",
            "question": "string"
        }}
    ]
}}

Transcript excerpt:

{chunk}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[{"role": "user", "content": prompt}],
    )

    ai_response = response["message"]["content"]

    try:
        result = json.loads(ai_response)
    except json.JSONDecodeError:
        return {"new_ambiguities": []}

    all_ambiguities = result.get("ambiguities", [])

    # Deduplicate against existing ambiguities AND previously seen live phrases
    existing_phrases = {a["phrase"] for a in sessions[meeting_id].get("ambiguities", [])}
    existing_phrases.update(already_seen)

    new_ambiguities = []
    for amb in all_ambiguities:
        phrase = amb.get("phrase", "")
        if phrase and phrase not in existing_phrases:
            new_ambiguities.append(amb)
            existing_phrases.add(phrase)
            sessions[meeting_id]["live_analyzed_phrases"].append(phrase)
            # ── FIX: persist into the main ambiguities list so that
            #    submitClarification can look them up by index
            sessions[meeting_id]["ambiguities"].append(amb)

    return {
        "new_ambiguities": new_ambiguities,
        # Return the current index of each new ambiguity so background.js
        # can broadcast the exact backend index
        "ambiguity_indices": [
            len(sessions[meeting_id]["ambiguities"]) - len(new_ambiguities) + i
            for i in range(len(new_ambiguities))
        ]
    }


@app.post("/meetings/{meeting_id}/analyze")
def analyze_meeting(meeting_id: str):

    # Check whether meeting exists
    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    # Get transcript
    transcript = sessions[meeting_id]["transcript"]

    # Make sure transcript exists
    if not transcript.strip():
        return {
            "error": "No transcript found for this meeting"
        }

    prompt = f"""
You are an expert Requirements Engineering assistant.

Analyze the following meeting transcript.

Identify statements that are:

1. Vague
2. Ambiguous
3. Incomplete
4. Not measurable
5. Not testable
6. Missing important details

For every issue provide:

- phrase
- reason
- missing_information
- severity
- question

Important rules:

- Do not invent stakeholder answers.
- Do not assume missing information.
- Only identify genuine ambiguity or incompleteness.
- Generate useful clarification questions.
- Return ONLY valid JSON.
- Do not use markdown.
- Do not include ```json.

Use exactly this structure:

{{
    "ambiguities": [
        {{
            "phrase": "string",
            "reason": "string",
            "missing_information": "string",
            "severity": "low | medium | high",
            "question": "string"
        }}
    ]
}}

Meeting transcript:

{transcript}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": prompt
            }
        ],
    )

    ai_response = response["message"]["content"]

    try:
        result = json.loads(ai_response)

    except json.JSONDecodeError:

        return {
            "error": "AI returned invalid JSON",
            "raw_response": ai_response
        }

    # Store AI analysis inside the meeting
    sessions[meeting_id]["ambiguities"] = result.get(
        "ambiguities",
        []
    )

    return {
        "meeting_id": meeting_id,
        "analysis": result
    }

@app.post("/meetings/{meeting_id}/clarifications")
def add_meeting_clarification(
    meeting_id: str,
    request: MeetingClarificationRequest
):

    # Check meeting
    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    ambiguities = sessions[meeting_id]["ambiguities"]

    # Check ambiguity index
    if request.ambiguity_index < 0:
        return {
            "error": "Invalid ambiguity index"
        }

    if request.ambiguity_index >= len(ambiguities):
        return {
            "error": "Ambiguity not found"
        }

    ambiguity = ambiguities[request.ambiguity_index]

    clarification = {
        "question": ambiguity["question"],
        "answer": request.answer,
        "original_phrase": ambiguity["phrase"],
        "reason": ambiguity["reason"],
        "status": "answered"
    }

    sessions[meeting_id]["clarifications"].append(
        clarification
    )

    return {
        "meeting_id": meeting_id,
        "clarification": clarification
    }

@app.post("/meetings/{meeting_id}/refine")
def refine_meeting_requirement(
    meeting_id: str,
    request: MeetingRefinementRequest
):

    # Check meeting
    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    clarifications = sessions[meeting_id]["clarifications"]

    # Check clarification index
    if request.clarification_index < 0:
        return {
            "error": "Invalid clarification index"
        }

    if request.clarification_index >= len(clarifications):
        return {
            "error": "Clarification not found"
        }

    clarification = clarifications[
        request.clarification_index
    ]

    prompt = f"""
You are an expert Requirements Engineering assistant.

Create a refined requirement using the following
stakeholder clarification.

Original stakeholder phrase:
{clarification["original_phrase"]}

Why clarification was required:
{clarification["reason"]}

Clarification question:
{clarification["question"]}

Stakeholder answer:
{clarification["answer"]}

Create a requirement that is:

- Clear
- Specific
- Unambiguous
- Testable
- Measurable when the stakeholder provided measurable information

Then classify the requirement as:

Functional Requirement
OR
Non-Functional Requirement

If it is a Non-Functional Requirement, choose an appropriate
category from:

- Performance
- Accuracy
- Fairness
- Explainability
- Security
- Reliability
- Usability

Important rules:

- Do not invent information.
- Do not add numbers that the stakeholder did not provide.
- Do not change the stakeholder's intended meaning.
- Do not claim something was specified if it wasn't.
- Return ONLY valid JSON.
- Do not use markdown.

Return exactly:

{{
    "requirement": "string",
    "type": "Functional Requirement | Non-Functional Requirement",
    "category": "string"
}}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": prompt
            }
        ],
    )

    ai_response = response["message"]["content"]

    try:
        result = json.loads(ai_response)

    except json.JSONDecodeError:

        return {
            "error": "AI returned invalid JSON",
            "raw_response": ai_response
        }

    # Generate requirement ID
    requirement_id = get_next_requirement_id(
    meeting_id,
    result["type"]
    )

    requirement = {
        "id": requirement_id,
        "statement": result["requirement"],
        "type": result["type"],
        "category": result["category"],
        "source_phrase": clarification["original_phrase"],
        "clarification_question": clarification["question"],
        "stakeholder_answer": clarification["answer"]
    }

    sessions[meeting_id]["requirements"].append(
        requirement
    )

    return {
        "meeting_id": meeting_id,
        "requirement": requirement
    }

@app.post("/meetings/{meeting_id}/baseline")
def generate_baseline_requirements(meeting_id: str):

    # Check meeting
    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    transcript = sessions[meeting_id]["transcript"]

    if not transcript.strip():
        return {
            "error": "No transcript found for this meeting"
        }

    prompt = f"""
You are an expert Requirements Engineering analyst.

Analyze the following stakeholder meeting transcript.

Extract the Functional Requirements and
Non-Functional Requirements that could be produced
WITHOUT asking clarification questions.

This is a BASELINE analysis.

Important:

- Do not ask clarification questions.
- Do not invent missing information.
- Preserve vague statements when they are part of the
  stakeholder's stated requirements.
- Do not turn vague statements into specific measurable
  requirements.
- Clearly mark requirements that appear incomplete.
- Separate Functional Requirements from
  Non-Functional Requirements.

For every requirement provide:

- id
- statement
- category
- needs_clarification

For Non-Functional Requirements, use categories such as:

- Performance
- Accuracy
- Fairness
- Explainability
- Security
- Reliability
- Usability

Return ONLY valid JSON.
Do not use markdown.
Do not include ```json.

Use exactly this structure:

{{
    "functional_requirements": [
        {{
            "id": "FR-01",
            "statement": "string",
            "category": "string",
            "needs_clarification": true
        }}
    ],
    "non_functional_requirements": [
        {{
            "id": "NFR-01",
            "statement": "string",
            "category": "Performance | Accuracy | Fairness | Explainability | Security | Reliability | Usability",
            "needs_clarification": true
        }}
    ]
}}

Transcript:

{transcript}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": prompt
            }
        ],
    )

    ai_response = response["message"]["content"]

    try:
        result = json.loads(ai_response)

    except json.JSONDecodeError:

        return {
            "error": "AI returned invalid JSON",
            "raw_response": ai_response
        }

    sessions[meeting_id]["baseline_requirements"] = result

    return {
        "meeting_id": meeting_id,
        "baseline": result
    }

def get_next_requirement_id(meeting_id: str, requirement_type: str):

    requirements = sessions[meeting_id]["requirements"]

    if requirement_type == "Functional Requirement":
        prefix = "FR"
    else:
        prefix = "NFR"

    count = 0

    for requirement in requirements:
        if requirement["type"] == requirement_type:
            count += 1

    return f"{prefix}-{count + 1:02d}"

@app.post("/evaluate-requirement")
def evaluate_requirement(
    request: RequirementEvaluationRequest
):

    prompt = f"""
You are an expert Requirements Engineering evaluator.

Evaluate the following requirement.

Requirement:
{request.requirement}

Evaluate it on exactly these six dimensions:

1. Completeness
2. Clarity
3. Unambiguity
4. Testability
5. Measurability
6. Consistency

Use a score from 1 to 5:

1 = Very Poor
2 = Poor
3 = Moderate
4 = Good
5 = Excellent

For each dimension provide:

- score
- explanation

Then calculate the overall score as the arithmetic
average of the six scores.

Important:

- Evaluate only the requirement provided.
- Do not invent missing stakeholder information.
- Do not rewrite the requirement.
- Do not assume requirements that are not present.
- Be strict about vague words such as:
  "fast", "quick", "good", "good enough", "soon",
  "strong", "reliable", etc.
- A requirement should score highly for measurability
  only if measurable criteria are actually provided.
- A requirement should score highly for testability
  only if a tester could determine whether it has
  been satisfied.
- Return ONLY valid JSON.
- Do not use markdown.
- Do not include ```json.

Return exactly this structure:

{{
    "requirement": "string",

    "scores": {{
        "completeness": {{
            "score": 1,
            "explanation": "string"
        }},
        "clarity": {{
            "score": 1,
            "explanation": "string"
        }},
        "unambiguity": {{
            "score": 1,
            "explanation": "string"
        }},
        "testability": {{
            "score": 1,
            "explanation": "string"
        }},
        "measurability": {{
            "score": 1,
            "explanation": "string"
        }},
        "consistency": {{
            "score": 1,
            "explanation": "string"
        }}
    }},

    "overall_score": 1.0
}}
"""

    response = ollama.chat(
        model="llama3.2",
        messages=[
            {
                "role": "user",
                "content": prompt
            }
        ],
    )

    ai_response = response["message"]["content"]

    try:
        result = json.loads(ai_response)

    except json.JSONDecodeError:

        return {
            "error": "AI returned invalid JSON",
            "raw_response": ai_response
        }

    return result

@app.post("/meetings/{meeting_id}/evaluate")
def evaluate_meeting(meeting_id: str):

    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    requirements = sessions[
        meeting_id
    ]["requirements"]

    if not requirements:
        return {
            "error": "No refined requirements found"
        }

    evaluations = []

    for requirement in requirements:

        prompt = f"""
You are an expert Requirements Engineering evaluator.

Evaluate this requirement:

{requirement["statement"]}

Score it from 1 to 5 on:

1. Completeness
2. Clarity
3. Unambiguity
4. Testability
5. Measurability
6. Consistency

1 = Very Poor
2 = Poor
3 = Moderate
4 = Good
5 = Excellent

Return ONLY valid JSON.

Use this structure:

{{
    "completeness": 1,
    "clarity": 1,
    "unambiguity": 1,
    "testability": 1,
    "measurability": 1,
    "consistency": 1
}}
"""

        response = ollama.chat(
            model="llama3.2",
            messages=[
                {
                    "role": "user",
                    "content": prompt
                }
            ],
        )

        ai_response = response["message"]["content"]

        try:
            scores = json.loads(ai_response)

        except json.JSONDecodeError:

            return {
                "error": "AI returned invalid JSON",
                "raw_response": ai_response
            }

        score_values = [
            scores["completeness"],
            scores["clarity"],
            scores["unambiguity"],
            scores["testability"],
            scores["measurability"],
            scores["consistency"]
        ]

        overall_score = round(
            sum(score_values) / len(score_values),
            2
        )

        evaluations.append({
            "requirement_id": requirement["id"],
            "scores": scores,
            "overall_score": overall_score
        })

    sessions[
        meeting_id
    ]["evaluations"]["refined"] = evaluations

    return {
        "meeting_id": meeting_id,
        "evaluations": evaluations
    }

@app.post("/meetings/{meeting_id}/evaluate-baseline")
def evaluate_baseline(meeting_id: str):

    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    baseline = sessions[
        meeting_id
    ]["baseline_requirements"]

    if not baseline:
        return {
            "error": "No baseline requirements found"
        }

    evaluations = []

    # Functional Requirements
    for requirement in baseline.get(
        "functional_requirements",
        []
    ):

        evaluations.append(
            evaluate_requirement_for_meeting(
                requirement,
                meeting_id,
                "baseline"
            )
        )

    # Non-Functional Requirements
    for requirement in baseline.get(
        "non_functional_requirements",
        []
    ):

        evaluations.append(
            evaluate_requirement_for_meeting(
                requirement,
                meeting_id,
                "baseline"
            )
        )

    sessions[
        meeting_id
    ]["evaluations"]["baseline"] = evaluations

    return {
        "meeting_id": meeting_id,
        "evaluations": evaluations
    }

@app.get("/meetings/{meeting_id}/comparison")
def compare_requirement_quality(meeting_id: str):

    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    evaluations = sessions[
        meeting_id
    ]["evaluations"]

    baseline = evaluations["baseline"]
    refined = evaluations["refined"]

    if not baseline:
        return {
            "error": "Baseline evaluation not found"
        }

    if not refined:
        return {
            "error": "Refined evaluation not found"
        }

    baseline_scores = []
    refined_scores = []

    for item in baseline:
        baseline_scores.append(
            item["overall_score"]
        )

    for item in refined:
        refined_scores.append(
            item["overall_score"]
        )

    baseline_average = round(
        sum(baseline_scores) /
        len(baseline_scores),
        2
    )

    refined_average = round(
        sum(refined_scores) /
        len(refined_scores),
        2
    )

    absolute_improvement = round(
        refined_average -
        baseline_average,
        2
    )

    if baseline_average > 0:
        percentage_improvement = round(
            (
                absolute_improvement /
                baseline_average
            ) * 100,
            2
        )
    else:
        percentage_improvement = 0

    return {
        "meeting_id": meeting_id,
        "baseline_average": baseline_average,
        "refined_average": refined_average,
        "absolute_improvement": absolute_improvement,
        "percentage_improvement": percentage_improvement
    }

@app.get("/meetings/{meeting_id}/comparison/dimensions")
def compare_dimensions(meeting_id: str):

    if meeting_id not in sessions:
        return {
            "error": "Meeting session not found"
        }

    evaluations = sessions[
        meeting_id
    ]["evaluations"]

    baseline = evaluations["baseline"]
    refined = evaluations["refined"]

    if not baseline or not refined:
        return {
            "error": "Both baseline and refined evaluations are required"
        }

    dimensions = [
        "completeness",
        "clarity",
        "unambiguity",
        "testability",
        "measurability",
        "consistency"
    ]

    result = {}

    for dimension in dimensions:

        baseline_values = []

        refined_values = []

        for item in baseline:
            baseline_values.append(
                item["scores"][dimension]
            )

        for item in refined:
            refined_values.append(
                item["scores"][dimension]
            )

        baseline_average = round(
            sum(baseline_values) /
            len(baseline_values),
            2
        )

        refined_average = round(
            sum(refined_values) /
            len(refined_values),
            2
        )

        result[dimension] = {
            "baseline": baseline_average,
            "refined": refined_average,
            "improvement": round(
                refined_average -
                baseline_average,
                2
            )
        }

    return {
        "meeting_id": meeting_id,
        "dimensions": result
    }