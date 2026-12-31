"""The trained Isolation Forest as plain numbers in a JSON file.

scikit-learn trains it, but neither the worker nor the browser needs scikit-learn to use it, and
no pickle has to be trusted. tests/test_model.py checks that the scores are those of scikit-learn.
"""

import json
from pathlib import Path

import numpy as np

# The dashboard on GitHub Pages runs the same file, so it lies where Pages can serve it.
MODEL_FILE = Path(__file__).resolve().parent.parent / "dashboard" / "data" / "forest.json"

# Anomaly at which share of harmless calibration windows, and the score it is given.
CALIBRATION = ((0.50, 0.10), (0.99, 0.50), (0.999, 0.65))
# The model can slow a client down. Only a fixed rule can block it, which starts at 0.85.
HIGHEST_SCORE = 0.84
LOG_FEATURES = (0, 1, 3)


def prepare(values):
    """Rate, variation and body variance span several powers of ten."""
    matrix = np.array(values, dtype=float).reshape(-1, 8)
    columns = list(LOG_FEATURES)
    matrix[:, columns] = np.log1p(matrix[:, columns])
    return matrix


def average_path(n):
    """Mean depth of an unsuccessful search in a tree of n points (Liu et al., 2008)."""
    if n <= 1:
        return 0.0
    if n == 2:
        return 1.0
    return 2.0 * (np.log(n - 1.0) + np.euler_gamma) - 2.0 * (n - 1.0) / n


def export(forest):
    """scikit-learn forest to lists. A leaf has feature -1 and its path length as threshold."""
    trees = []
    for estimator in forest.estimators_:
        tree = estimator.tree_
        depth = np.zeros(tree.node_count)
        for node in range(tree.node_count):
            for child in (tree.children_left[node], tree.children_right[node]):
                if child != -1:
                    depth[child] = depth[node] + 1
        leaf = tree.children_left == -1
        value = np.where(
            leaf,
            depth + np.array([average_path(n) for n in tree.n_node_samples]),
            tree.threshold,
        )
        trees.append(
            {
                "feature": np.where(leaf, -1, tree.feature).tolist(),
                "value": [round(float(v), 5) for v in value],
                "left": tree.children_left.tolist(),
                "right": tree.children_right.tolist(),
            }
        )
    return {"normal_path": float(average_path(forest.max_samples_)), "trees": trees}


class Forest:
    def __init__(self, data):
        self.data = data
        self.trees = [
            tuple(np.array(tree[key]) for key in ("feature", "value", "left", "right"))
            for tree in data["trees"]
        ]

    @classmethod
    def load(cls, path=MODEL_FILE):
        return cls(json.loads(Path(path).read_text(encoding="utf-8")))

    def anomaly(self, values):
        """0 to 1, higher is odder. The same number as -score_samples in scikit-learn."""
        matrix = prepare(values)
        rows = np.arange(len(matrix))
        total = np.zeros(len(matrix))
        for feature, value, left, right in self.trees:
            node = np.zeros(len(matrix), dtype=int)
            while True:
                inner = feature[node] != -1
                if not inner.any():
                    break
                goes_left = matrix[rows, feature[node]] <= value[node]
                node = np.where(inner, np.where(goes_left, left[node], right[node]), node)
            total += value[node]
        return 2.0 ** (-total / len(self.trees) / self.data["normal_path"])

    def score(self, values):
        """Threat score. The calibration points say how many harmless windows reach it."""
        points = self.data["calibration"]
        anomaly = self.anomaly(values)
        inside = np.interp(anomaly, [p["anomaly"] for p in points], [p["score"] for p in points])
        before, last = points[-2:]
        slope = (last["score"] - before["score"]) / (last["anomaly"] - before["anomaly"])
        beyond = last["score"] + (anomaly - last["anomaly"]) * slope
        return np.minimum(np.where(anomaly > last["anomaly"], beyond, inside), HIGHEST_SCORE)
