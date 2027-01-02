const {download,bundled,ru}=require('../runtime/dictation-models.cjs');
download(bundled,ru).catch(()=>{
  console.error('Russian dictation model download or verification failed.');
  process.exitCode=1;
});
