// The deployment build shares the snapshot ABI with the compiler host.
// Satisfy the runtime's remaining compile-time interfaces with no code
// generators. Wasm is never exposed in a deployment context.
#include "src/compiler-dispatcher/optimizing-compile-dispatcher.h"
#include "src/compiler/fast-api-calls.h"
#include "src/compiler/turboshaft/wasm-turboshaft-compiler.h"
#include "src/compiler/wasm-call-descriptors.h"
#include "src/compiler/wasm-compiler.h"
#include "src/execution/tiering-manager.h"
#include "src/objects/js-function-inl.h"
#include "src/regexp/x64/regexp-macro-assembler-x64.h"
#include "src/wasm/baseline/liftoff-compiler.h"
#include "src/wasm/baseline/liftoff-varstate.h"

namespace v8::internal {

// Preserve interrupt checks for termination and GC. Never request feedback,
// enqueue a compilation or update an OSR target.
int TieringManager::InterruptBudgetFor(Isolate*, Tagged<JSFunction>,
                                       std::optional<CodeKind>) {
  return 1024 * 1024;
}
void TieringManager::OnInterruptTick(DirectHandle<JSFunction> function,
                                     CodeKind) {
  function->SetInterruptBudget(isolate_, BudgetModification::kReset);
}
void TieringManager::NotifyICChanged(Tagged<FeedbackVector>) {}
void TieringManager::RequestOsrAtNextOpportunity(Tagged<JSFunction>) {}
void TieringManager::MarkForMaglevOptimization(Tagged<JSFunction>) {}
void TieringManager::MarkForTurboFanOptimization(Tagged<JSFunction>) {}
void TraceManualRecompile(Tagged<JSFunction>, CodeKind, ConcurrencyMode) {}

namespace compiler {
bool fast_api_call::CanOptimizeFastSignature(const CFunctionInfo*) {
  return false;
}
WasmCallDescriptors::WasmCallDescriptors(AccountingAllocator*)
    : bigint_to_i64_descriptor_(nullptr),
      bigint_to_i64_descriptor_with_framestate_(nullptr) {}
wasm::WasmCompilationResult CompileWasmImportCallWrapper(
    wasm::ImportCallKind, const wasm::CanonicalSig*, int, wasm::Suspend) {
  UNREACHABLE();
}
wasm::WasmCompilationResult CompileWasmStackEntryWrapper(
    const wasm::CanonicalSig*) { UNREACHABLE(); }
wasm::WasmCompilationResult CompileWasmCapiCallWrapper(
    const wasm::CanonicalSig*) { UNREACHABLE(); }
wasm::WasmCompilationResult CompileWasmJSFastCallWrapper(
    const wasm::CanonicalSig*, DirectHandle<JSReceiver>) { UNREACHABLE(); }
wasm::WasmCompilationResult turboshaft::ExecuteTurboshaftWasmCompilation(
    wasm::CompilationEnv*, WasmCompilationData&, wasm::WasmDetectedFeatures*,
    DelayedCounterUpdates*) { UNREACHABLE(); }
}  // namespace compiler

namespace wasm {
LiftoffCompilationContext::LiftoffCompilationContext() = default;
LiftoffCompilationContext::~LiftoffCompilationContext() = default;
void LiftoffCompilationContext::ReleaseCode() {}
WasmCompilationResult ExecuteLiftoffCompilation(
    CompilationEnv*, const FunctionBody&, const LiftoffOptions&) {
  UNREACHABLE();
}
std::unique_ptr<DebugSideTable> GenerateLiftoffDebugSideTable(const WasmCode*) {
  UNREACHABLE();
}
std::ostream& operator<<(std::ostream&, LiftoffVarState) { UNREACHABLE(); }
}  // namespace wasm
}  // namespace v8::internal

// Retain the external-reference table slot expected by the startup snapshot.
namespace v8::internal::regexp {
int RegExpMacroAssemblerX64::CheckStackGuardState(Address*, Address, Address,
                                                uintptr_t) {
  UNREACHABLE();
}
}  // namespace v8::internal::regexp

// V8 owns these handles for the lifetime of the isolate group. Keep the
// lifecycle interface without starting threads or compiling queued work.
namespace v8::internal {
OptimizingCompileTaskExecutor::OptimizingCompileTaskExecutor()
    : input_queue_(0), recompilation_delay_(0) {}
OptimizingCompileTaskExecutor::~OptimizingCompileTaskExecutor() = default;
void OptimizingCompileTaskExecutor::EnsureStarted() {}
void OptimizingCompileTaskExecutor::Stop() {}
OptimizingCompileDispatcher::OptimizingCompileDispatcher(
    Isolate* isolate, OptimizingCompileTaskExecutor* executor)
    : isolate_(isolate), task_executor_(executor) {}
OptimizingCompileDispatcher::~OptimizingCompileDispatcher() = default;
void OptimizingCompileDispatcher::WaitUntilCompilationJobsDone() {}
void OptimizingCompileDispatcher::InstallOptimizedFunctions() {}
void OptimizingCompileDispatcher::StartTearDown() {}
void OptimizingCompileDispatcher::FinishTearDown() {}
bool OptimizingCompileDispatcher::HasJobs() { return false; }
void OptimizingCompileDispatcher::Flush(BlockingBehavior) {}
void OptimizingCompileDispatcher::InstallOptimizedFunctionsIfReady(
    DirectHandle<JSFunction>, std::optional<BytecodeOffset>) {}
}  // namespace v8::internal
