const express = require('express');
const router = express.Router();
const http = require('http');
const Student = require('../models/Student');
const { buildMLFeatureVector } = require('../utils/scoreMapper');
const { GoogleGenerativeAI } = require('@google/generative-ai');

async function generateFeedback(student, mlProbability, mlPrediction) {
  const prompt = `You are a senior placement counselor. A student completed a placement readiness evaluation. Generate a detailed, actionable report.

## STUDENT DATA
- CGPA: ${student.cgpa}/9.1 (placed avg: 8.02)
- SSC: ${student.sscMarks}%, HSC: ${student.hscMarks}%
- Internships: ${student.internships}/2, Projects: ${student.projects}/3, Workshops: ${student.workshopsCertifications}/3
- Extracurricular: ${student.extracurricularActivities}, Placement Training: ${student.placementTraining}
- Aptitude: ${student.aptitudeTestScore}/90 (placed avg: 84.46), Raw: ${student.aptitudeRawScore}/20
- Coding: Q1=${student.codingQ1Score}/10, Q2=${student.codingQ2Score}/10, Q3=${student.codingQ3Score}/10, Total=${student.codingTotalScore}/30
- Communication (AI): ${student.softSkillsRating}/4.8 (placed avg: 4.53)
- ML Prediction: ${(mlProbability * 100).toFixed(1)}% → ${mlPrediction}

Respond ONLY with valid JSON (no markdown, no code blocks):
{
  "overallSummary": "<2-3 sentences with specific numbers>",
  "prediction": {"probability": ${(mlProbability * 100).toFixed(1)}, "verdict": "${mlPrediction}", "verdictExplanation": "<1-2 sentences>"},
  "strengths": ["<strength with score>", "<strength with score>", "<strength with score>"],
  "areasOfImprovement": [{"area": "<name>", "currentStatus": "<score>", "target": "<placed avg>", "gap": "<difference>", "actionPlan": "<3 steps>"}],
  "codingFeedback": "<specific feedback on ${student.codingTotalScore}/30>",
  "communicationFeedback": "<feedback on ${student.softSkillsRating}/4.8>",
  "aptitudeFeedback": "<feedback on ${student.aptitudeTestScore}/90>",
  "academicFeedback": "<CGPA ${student.cgpa} feedback>",
  "thirtyDayPlan": ["<Week 1>", "<Week 2>", "<Week 3>", "<Week 4>"],
  "companyTierRecommendation": "<Tier 1/2/3 recommendation>",
  "motivationalClose": "<2-3 sentences>"
}`;

  // Try 1: Ollama (local, no rate limits)
  try {
    const ollamaUrl = process.env.OLLAMA_URL || 'http://localhost:11434';
    const ollamaModel = process.env.OLLAMA_MODEL || 'llama3';
    const ollamaRes = await Promise.race([
      fetch(`${ollamaUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: ollamaModel, prompt, stream: false, options: { temperature: 0.3 } })
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT')), 60000))
    ]);
    if (ollamaRes.ok) {
      const data = await ollamaRes.json();
      const text = (data.response || '').replace(/```json\s*/gi, '').replace(/```\s*/gi, '').trim();
      const match = text.match(/\{[\s\S]*\}/);
      if (match) {
        console.log('[Feedback] ✓ Generated via Ollama');
        return JSON.parse(match[0]);
      }
    }
  } catch (e) {
    console.log(`[Feedback] Ollama unavailable: ${e.message?.substring(0, 60)}`);
  }

  // Try 2: Gemini API
  try {
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt > 0) await new Promise(r => setTimeout(r, 4000 * attempt));
        const result = await model.generateContent(prompt);
        const text = result.response.text().trim().replace(/```json|```/g, '');
        console.log('[Feedback] ✓ Generated via Gemini');
        return JSON.parse(text);
      } catch (err) {
        if (attempt < 2 && (err.status === 429 || err.message?.includes('429'))) continue;
        throw err;
      }
    }
  } catch (e) {
    console.log(`[Feedback] Gemini unavailable: ${e.message?.substring(0, 60)}`);
  }

  // Fallback: return null — predict.js will handle
  console.log('[Feedback] Both Ollama and Gemini unavailable');
  return null;
}

// POST /api/predict/:studentId
router.post('/:studentId', async (req, res) => {
  try {
    const student = await Student.findById(req.params.studentId);
    if (!student) return res.status(404).json({ error: 'Student not found' });

    // Build feature vector — 11 features including CodingScore
    const features = buildMLFeatureVector(student);
    console.log(`[Predict] Student ${req.params.studentId} DB scores: aptitude=${student.aptitudeTestScore}, coding=${student.codingTotalScore} (Q1:${student.codingQ1Score} Q2:${student.codingQ2Score} Q3:${student.codingQ3Score}), softSkills=${student.softSkillsRating}`);
    console.log(`[Predict] ML features:`, JSON.stringify(features));

    // ─── Fallback ML predictor (pure Node.js, no Flask needed) ───
    function fallbackMLPredict(f) {
      // Weighted scoring calibrated to the training dataset
      // Placed averages: CGPA 8.02, Internships 1.25, Projects 2.51,
      // Workshops 1.40, Aptitude 84.46, SoftSkills 4.53, SSC 74.92, HSC 79.81, Coding 21
      const weights = {
        CGPA:         { weight: 0.15, min: 6.5, max: 9.1 },
        Internships:  { weight: 0.08, min: 0,   max: 2   },
        Projects:     { weight: 0.10, min: 0,   max: 3   },
        'Workshops/Certifications': { weight: 0.05, min: 0, max: 3 },
        AptitudeTestScore: { weight: 0.15, min: 60, max: 90 },
        SoftSkillsRating:  { weight: 0.10, min: 3.0, max: 4.8 },
        SSC_Marks:    { weight: 0.05, min: 55,  max: 90  },
        HSC_Marks:    { weight: 0.05, min: 57,  max: 88  },
        CodingScore:  { weight: 0.17, min: 0,   max: 30  },
      };
      const binaryBonus = {
        ExtracurricularActivities: 0.05,
        PlacementTraining: 0.05,
      };

      let score = 0;
      for (const [key, cfg] of Object.entries(weights)) {
        const raw = Number(f[key]) || 0;
        const normalized = Math.min(1, Math.max(0, (raw - cfg.min) / (cfg.max - cfg.min)));
        score += normalized * cfg.weight;
      }
      for (const [key, w] of Object.entries(binaryBonus)) {
        if (f[key] === 'Yes' || f[key] === 1) score += w;
      }

      // Apply sigmoid-like curve to get probability (0..1)
      const probability = Math.min(0.98, Math.max(0.02, score));
      const prediction = probability >= 0.5 ? 'Placed' : 'NotPlaced';
      return {
        probability: parseFloat(probability.toFixed(4)),
        prediction,
        confidence: parseFloat(Math.max(probability, 1 - probability).toFixed(4)),
        source: 'fallback'
      };
    }

    // Call Flask ML service, fall back to local predictor
    let mlResult;
    try {
      mlResult = await new Promise((resolve, reject) => {
        const postData = JSON.stringify(features);
        const flaskReq = http.request({
          hostname: 'localhost',
          port: 5001,
          path: '/predict',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) }
        }, (flaskRes) => {
          let body = '';
          flaskRes.on('data', c => body += c);
          flaskRes.on('end', () => {
            try { const parsed = JSON.parse(body); parsed.source = 'flask'; resolve(parsed); }
            catch(e) { reject(new Error('Invalid Flask response')); }
          });
        });
        flaskReq.on('error', reject);
        flaskReq.setTimeout(10000, () => { flaskReq.destroy(); reject(new Error('Flask timeout')); });
        flaskReq.write(postData);
        flaskReq.end();
      });
    } catch (flaskErr) {
      console.error('Flask ML service unavailable, using fallback predictor:', flaskErr.message);
      mlResult = fallbackMLPredict(features);
    }

    // Generate Gemini feedback
    let geminiFeedback = null;
    let geminiFeedbackRaw = null;
    try {
      geminiFeedback = await generateFeedback(student, mlResult.probability, mlResult.prediction);
    } catch (geminiErr) {
      console.error('Gemini feedback error:', geminiErr);
      geminiFeedbackRaw = geminiErr.message || 'Gemini feedback generation failed';
    }

    // Save results
    await Student.findByIdAndUpdate(req.params.studentId, {
      mlProbability: mlResult.probability,
      mlPrediction: mlResult.prediction,
      geminiFeedbackRaw: geminiFeedbackRaw || JSON.stringify(geminiFeedback),
      geminiFeedbackParsed: geminiFeedback,
      predictionCompletedAt: new Date()
    });

    // Build response
    const response = {
      student: {
        name: student.name,
        email: student.email,
        cgpa: student.cgpa,
        internships: student.internships,
        projects: student.projects,
        workshopsCertifications: student.workshopsCertifications,
        extracurricularActivities: student.extracurricularActivities,
        placementTraining: student.placementTraining,
        sscMarks: student.sscMarks,
        hscMarks: student.hscMarks,
        aptitudeRawScore: student.aptitudeRawScore,
        aptitudeTestScore: student.aptitudeTestScore,
        codingQ1Score: student.codingQ1Score,
        codingQ2Score: student.codingQ2Score,
        codingQ3Score: student.codingQ3Score,
        codingTotalScore: student.codingTotalScore,
        softSkillsRating: student.softSkillsRating,
        communicationRawScores: student.communicationRawScores
      },
      prediction: mlResult,
      geminiFeedback,
      scoreBreakdown: {
        aptitude: {
          raw: student.aptitudeRawScore,
          mapped: student.aptitudeTestScore,
          outOf: 90,
          placedAvg: 84.46
        },
        coding: {
          q1: student.codingQ1Score,
          q2: student.codingQ2Score,
          q3: student.codingQ3Score,
          total: student.codingTotalScore,
          outOf: 30,
          placedAvg: 21
        },
        communication: {
          rawScores: student.communicationRawScores,
          avg: student.communicationRawScores ? Math.round(student.communicationRawScores.reduce((a, b) => a + b, 0) / student.communicationRawScores.length) : 0,
          mapped: student.softSkillsRating,
          outOf: 4.8,
          placedAvg: 4.53
        },
        academic: {
          cgpa: student.cgpa,
          ssc: student.sscMarks,
          hsc: student.hscMarks,
          cgpaPlacedAvg: 8.02
        }
      }
    };

    res.json(response);
  } catch (err) {
    console.error('Predict error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
