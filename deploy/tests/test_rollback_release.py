import unittest
import test_rollback_race as fixture
class RollbackReleaseTests(unittest.TestCase):
 def test_release_rollback_targets_only_app_and_uses_saved_image_id(self):
  result,calls,_=fixture.RollbackRaceTests().scenario('clean')
  self.assertEqual(result.returncode,0,result.stderr)
  self.assertIn('up -d --no-deps --force-recreate app',calls)
  self.assertNotIn('down',calls);self.assertNotIn('volume rm',calls);self.assertNotIn('restart',calls)
if __name__=='__main__':unittest.main(verbosity=2)
