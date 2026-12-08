"""CPU-only protocol checks do not load weights or acquire the CUDA device."""
import unittest
import importlib.util
from pathlib import Path

_spec=importlib.util.spec_from_file_location('laya_quiet_worker',Path(__file__).with_name('worker.py'))
_worker=importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_worker)
quiet_milliseconds=_worker.quiet_milliseconds


class QuietDelayTests(unittest.TestCase):
    def distribution(self, **weights):
        return {key: weights.get(key, 0) for key in ['zero', 'one', 'two', 'three', 'four', 'five']}

    def test_expected_delay_and_endpoints(self):
        self.assertEqual(quiet_milliseconds(self.distribution(zero=1)), 0)
        self.assertEqual(quiet_milliseconds(self.distribution(five=1)), 5000)
        self.assertEqual(quiet_milliseconds(self.distribution(one=.25, four=.75)), 3250)

    def test_rejects_incomplete_and_invalid_distributions(self):
        invalid = [{'zero': 1}, self.distribution(two=.5), self.distribution(three=float('nan')),
                   self.distribution(zero=-1, five=2), self.distribution(zero=True)]
        for probabilities in invalid:
            with self.subTest(probabilities=probabilities), self.assertRaises(ValueError):
                quiet_milliseconds(probabilities)


if __name__ == '__main__':
    unittest.main()
